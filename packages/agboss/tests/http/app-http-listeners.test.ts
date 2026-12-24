/**
 * #1617 AC1: a mounted handler that is async — a rejection is a `500` told to `onError`, never an unhandled one that ends the
 * process —, a body over its bound answered before the upload ends, and a target the URL parser refuses.
 */
import { connect } from "node:net";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createAppHttpHandler } from "../../src/http/app-http-handler.js";
import { serveAppHttp } from "../../src/http/app-http-server.js";
import type {
  AppHttpOptions,
  NodeHttpHandler,
  RunningAppHttpServer,
} from "../../src/http/app-http-types.js";
import { kilobytes } from "../../src/units/index.js";
import { fakeApp } from "./fixtures/fake-app.js";
import { deferred } from "./fixtures/deferred.js";

const running: RunningAppHttpServer[] = [];
const rejections: unknown[] = [];
const onRejection = (reason: unknown): void => {
  rejections.push(reason);
};
afterEach(async () => {
  await Promise.allSettled(running.splice(0).map((server) => server.close()));
});

const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const rejecting: NodeHttpHandler = async () => {
  await turn();
  throw new TypeError("secret-in-message");
};

const mounts: [string, string, AppHttpOptions][] = [
  ["a route", "/r", { routes: [{ pathPrefix: "/r", handler: rejecting }] }],
  ["the control plane", "/control/v1/x", { controlPlane: { listener: { handler: rejecting } } }],
  [
    "a node webhook",
    "/h",
    {
      webhooks: [
        {
          path: "/h",
          listener: { kind: "node-http", handle: async (req, res) => rejecting(req, res) },
        },
      ],
    },
  ],
];

async function serve(options: AppHttpOptions) {
  const fake = fakeApp();
  const server = await serveAppHttp(fake.app, {
    port: 0,
    host: "127.0.0.1",
    handleSignals: false,
    ...options,
  });
  running.push(server);
  return { fake, server };
}

describe("#1617 AC1: a handler that is async", () => {
  it.each(mounts)(
    "%s that rejects is a 500 with no text, told to onError, on a socket and through fetch; no rejection is left unhandled",
    async (_name, path, options) => {
      const told: unknown[] = [];
      const given = { ...options, onError: (error: unknown) => told.push(error) };
      const { server } = await serve(given);
      process.on("unhandledRejection", onRejection);

      const overSocket = await fetch(`${server.url}${path}`);
      const fetched = await createAppHttpHandler(fakeApp().app, given).fetch(
        new Request(`http://adapter.test${path}`),
      );
      await turn();
      process.off("unhandledRejection", onRejection);

      expect([overSocket.status, fetched.status]).toEqual([500, 500]);
      expect(await overSocket.text()).toBe("");
      expect(told).toEqual([expect.any(TypeError), expect.any(TypeError)]);
      expect(rejections.splice(0)).toEqual([]);
    },
  );

  it("one that rejects after its head cuts the response: the caller sees an error, not a whole answer", async () => {
    const told: unknown[] = [];
    const { server } = await serve({
      onError: (error) => told.push(error),
      routes: [
        {
          pathPrefix: "/r",
          handler: async (_req, res) => {
            res.writeHead(200, { "content-length": "100" });
            res.write("part");
            await turn();
            throw new Error("late");
          },
        },
      ],
    });

    await expect(fetch(`${server.url}/r`).then((answer) => answer.text())).rejects.toThrow();
    expect(told).toHaveLength(1);
  });

  it("one that rejects after setting headers leaves none of them on the 500", async () => {
    const { server } = await serve({
      routes: [
        {
          pathPrefix: "/r",
          handler: async (_req, res) => {
            res.setHeader("content-length", "100");
            res.setHeader("set-cookie", "session=1");
            await turn();
            throw new Error("late");
          },
        },
      ],
    });

    const answer = await fetch(`${server.url}/r`);

    expect(answer.status).toBe(500);
    expect(await answer.text()).toBe("");
    expect(answer.headers.get("set-cookie")).toBeNull();
  });

  it("the drain waits for the work a handler does after its answer", async () => {
    const work = deferred<undefined>();
    const handler = createAppHttpHandler(fakeApp().app, {
      routes: [
        {
          pathPrefix: "/r",
          handler: async (_req, res) => {
            res.writeHead(202).end();
            await work.promise;
          },
        },
      ],
    });
    expect((await handler.fetch(new Request("http://adapter.test/r"))).status).toBe(202);
    let isDrained = false;

    const draining = handler.drain().then(() => {
      isDrained = true;
    });
    for (let count = 0; count < 5; count += 1) await turn();
    expect(isDrained).toBe(false);
    work.resolve(undefined);
    await draining;

    expect(isDrained).toBe(true);
  });
});

/** What a peer that never ends its upload reads back, once the server closes the connection. */
function answerTo(port: number, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(message));
    let text = "";
    socket.on("data", (part) => (text += part.toString()));
    socket.on("close", () => {
      resolve(text);
    });
    socket.on("error", reject);
  });
}

describe("#1617 AC1: a raw-body webhook's bound", () => {
  const bounded = (calls: unknown[]): AppHttpOptions => ({
    webhooks: [
      {
        path: "/h",
        listener: {
          kind: "raw-body",
          handle: (request) => {
            calls.push(request);
            return Promise.resolve({ status: 200 });
          },
          maxBodyBytes: kilobytes(1),
        },
      },
    ],
  });

  it("a content-length over it is 413 at once, before a byte of the body, and the connection is closed", async () => {
    const calls: unknown[] = [];
    const { server } = await serve(bounded(calls));

    const text = await answerTo(
      server.port,
      "POST /h HTTP/1.1\r\nhost: x\r\ncontent-length: 1000000\r\n\r\n",
    );

    expect(text).toMatch(/^HTTP\/1\.1 413 /u);
    expect(text.toLowerCase()).toContain("connection: close");
    expect(calls).toEqual([]);
  });

  it("a body with no length is 413 at the first byte over, while the upload goes on, and the connection is closed", async () => {
    const calls: unknown[] = [];
    const { server } = await serve(bounded(calls));

    const text = await answerTo(
      server.port,
      `POST /h HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\n\r\n401\r\n${"x".repeat(1025)}\r\n`,
    );

    expect(text).toMatch(/^HTTP\/1\.1 413 /u);
    expect(text.toLowerCase()).toContain("connection: close");
    expect(calls).toEqual([]);
  });

  it("an answer that breaks after its head was written cuts the response, and onError is told", async () => {
    const told: unknown[] = [];
    const handler = createAppHttpHandler(fakeApp().app, {
      onError: (error) => told.push(error),
      webhooks: [
        {
          path: "/h",
          listener: {
            kind: "raw-body",
            handle: () => Promise.resolve({ status: 200, body: 5 as never }),
          },
        },
      ],
    });

    await expect(
      handler.fetch(new Request("http://adapter.test/h", { method: "POST", body: "x" })),
    ).rejects.toThrow("the listener ended without a response");
    expect(told).toEqual([expect.any(TypeError)]);
  });

  it("through fetch the rest of the upload is let go of", async () => {
    let wasCancelled = false;
    const calls: unknown[] = [];
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await turn();
        if (!wasCancelled) controller.enqueue(new Uint8Array(1000));
      },
      cancel() {
        wasCancelled = true;
      },
    });
    const handler = createAppHttpHandler(fakeApp().app, bounded(calls));

    const answer = await handler.fetch(
      new Request("http://adapter.test/h", { method: "POST", body, duplex: "half" }),
    );
    for (let count = 0; count < 5; count += 1) await turn();

    expect(answer.status).toBe(413);
    expect(wasCancelled).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("#1617 AC1: a target the URL parser refuses", () => {
  it("is a 400 that tells onError nothing", async () => {
    const told: unknown[] = [];
    const handler = createAppHttpHandler(fakeApp().app, { onError: (error) => told.push(error) });
    const answered: number[] = [];
    const res = {
      writableFinished: true,
      writeHead: (status: number) => {
        answered.push(status);
        return { end: () => undefined };
      },
    };

    handler.listener({ url: "/\\[" } as IncomingMessage, res as never);
    await turn();

    expect(answered).toEqual([400]);
    expect(told).toEqual([]);
  });
});

describe("#1617 AC1: what a failed webhook leaves on the wire and in the log", () => {
  it("a header node refuses is a 502 with its own reason phrase, not that of the answer it replaced", async () => {
    const { server } = await serve({
      webhooks: [
        {
          path: "/h",
          listener: {
            kind: "raw-body",
            handle: () =>
              Promise.resolve({ status: 200, headers: { "x-a": "a\r\nset-cookie: b=1" } }),
          },
        },
      ],
    });

    const answer = await fetch(`${server.url}/h`, { method: "POST", body: "x" });

    expect([answer.status, answer.statusText]).toEqual([502, "Bad Gateway"]);
    expect(answer.headers.get("set-cookie")).toBeNull();
  });

  it("an upload its caller gives up is no failure of the adapter: nothing is logged or told", async () => {
    const told: unknown[] = [];
    const { fake, server } = await serve({
      onError: (error) => told.push(error),
      webhooks: [
        {
          path: "/h",
          listener: { kind: "raw-body", handle: () => Promise.resolve({ status: 200 }) },
        },
      ],
    });
    const socket = connect(server.port, "127.0.0.1");
    socket.on("error", () => undefined);
    socket.write("POST /h HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nabc");
    await (await fetch(`${server.url}/livez`)).text();

    socket.destroy();
    await server.close();

    expect(told).toEqual([]);
    expect(fake.logged).toEqual([]);
  });

  it("a handler that ends its answer and then rejects does not cut what is still being sent", async () => {
    const size = 20_000_000;
    const { server } = await serve({
      routes: [
        {
          pathPrefix: "/big",
          handler: (_req, res) => {
            res.end("x".repeat(size));
            return Promise.reject(new Error("after the end"));
          },
        },
      ],
    });

    expect((await (await fetch(`${server.url}/big`)).text()).length).toBe(size);
  });
});
