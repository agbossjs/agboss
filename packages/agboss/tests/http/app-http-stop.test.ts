/**
 * #1617 AC1: the stop of `serveAppHttp` seen from its sockets — a connection that never becomes a request does not hold
 * `app.close` back, a webhook answered `200` during the drain has its background work awaited, and a second signal cuts the
 * wait instead of killing the process in the middle of `app.close`.
 */
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createAppHttpHandler } from "../../src/http/app-http-handler.js";
import { serveAppHttp } from "../../src/http/app-http-server.js";
import type {
  HttpWebhookMount,
  RunningAppHttpServer,
  ServeAppHttpOptions,
} from "../../src/http/app-http-types.js";
import { seconds } from "../../src/units/index.js";
import { deferred } from "./fixtures/deferred.js";
import { fakeApp } from "./fixtures/fake-app.js";

const running: RunningAppHttpServer[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.allSettled(running.splice(0).map((server) => server.close()));
  process.exitCode = undefined;
});

const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** Polls with `turn()` until `done()`; a test's own timeout ends a loop that never does. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await turn();
}

async function serve(options: ServeAppHttpOptions = {}) {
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

/** A TCP connection to the server, what it wrote first, and what came back on it. */
async function connected(server: RunningAppHttpServer, first = "") {
  const socket = connect(server.port, "127.0.0.1");
  sockets.push(socket);
  let text = "";
  socket.on("data", (chunk: Buffer) => {
    text += chunk.toString("latin1");
  });
  socket.on("error", () => undefined);
  await new Promise<void>((resolve) => {
    socket.once("connect", resolve);
  });
  if (first !== "") socket.write(first);
  return { socket, received: () => text };
}

const post = (path: string): string =>
  `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\n\r\nA`;

/** A webhook acknowledged at once whose work goes on until `finish()`: what a Slack listener does. */
function acknowledging(path: string) {
  const work = new Set<Promise<void>>();
  const held = deferred<undefined>();
  const mount: HttpWebhookMount = {
    path,
    listener: {
      kind: "raw-body",
      handle: () => {
        const one: Promise<void> = held.promise.then(() => {
          work.delete(one);
        });
        work.add(one);
        return Promise.resolve({ status: 200, body: "ack" });
      },
      settled: async () => {
        while (work.size > 0) await Promise.all([...work]);
      },
    },
  };
  return {
    mount,
    pending: () => work.size,
    finish: () => {
      held.resolve(undefined);
    },
  };
}

describe("#1617 AC1: a connection that is no request does not hold the stop back", () => {
  it.each([
    ["sends nothing", ""],
    ["sends half a request head", "GET /livez HTTP/1.1\r\nHost: x\r\n"],
    [
      "is answered while its body is still being sent",
      "POST /nope HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nabc",
    ],
  ])("one that %s: app.close begins with no wait of the clock", async (_what, first) => {
    const { fake, server } = await serve();
    const client = await connected(server, first);
    // another connection is served: the first is accepted by then
    await (await fetch(`${server.url}/livez`)).text();
    if (first.startsWith("POST")) await until(() => client.received().includes("404"));

    await server.close();

    expect(fake.events).toEqual(["close undefined"]);
  });
});

describe("#1617 AC1: a webhook answered during the drain", () => {
  it("the answers say Connection: close once the server no longer listens, so no request follows on them", async () => {
    const slow = deferred<undefined>();
    const { server } = await serve({
      routes: [{ pathPrefix: "/r", handler: (_req, res) => slow.promise.then(() => res.end("r")) }],
    });
    const client = await connected(server, "GET /r HTTP/1.1\r\nHost: x\r\n\r\n");
    await (await fetch(`${server.url}/livez`)).text();

    const closing = server.close();
    await turn();
    slow.resolve(undefined);
    await closing;
    await until(() => client.socket.destroyed);

    expect(client.received()).toMatch(/^HTTP\/1\.1 200 OK/u);
    expect(client.received().toLowerCase()).toContain("connection: close");
  });

  it("one taken on a kept-alive connection after listening stopped is answered, and its work awaited before app.close", async () => {
    const slack = acknowledging("/slack");
    const streaming = deferred<undefined>();
    const { fake, server } = await serve({
      webhooks: [slack.mount],
      routes: [
        {
          // its head is out before the stop, so this connection was told it is kept alive
          pathPrefix: "/r",
          handler: (_req, res) => {
            res.writeHead(200, { "content-length": "1" }).flushHeaders();
            return streaming.promise.then(() => res.end("r"));
          },
        },
      ],
    });
    const client = await connected(server, "GET /r HTTP/1.1\r\nHost: x\r\n\r\n");
    await until(() => client.received().includes("200"));
    const closing = server.close();
    await turn();

    client.socket.write(post("/slack")); // pipelined: answered once the first is
    await until(() => slack.pending() === 1);
    streaming.resolve(undefined);
    for (let i = 0; i < 5; i++) await turn();
    expect(fake.events).toEqual([]);
    slack.finish();
    await closing;

    expect(slack.pending()).toBe(0);
    expect(fake.events).toEqual(["close undefined"]);
  });

  it("drain() alone: one accepted while the settled() of another mount is awaited is waited for", async () => {
    const slack = acknowledging("/slack");
    const other = deferred<undefined>();
    const handler = createAppHttpHandler(fakeApp().app, {
      webhooks: [
        slack.mount,
        {
          path: "/other",
          listener: {
            kind: "raw-body",
            handle: () => Promise.resolve({ status: 200 }),
            settled: () => other.promise,
          },
        },
      ],
    });
    let isDrained = false;
    const draining = handler.drain().then(() => {
      isDrained = true;
    });
    await turn();

    const answer = await handler.fetch(
      new Request("http://adapter.test/slack", { method: "POST", body: "A" }),
    );
    other.resolve(undefined);
    for (let i = 0; i < 5; i++) await turn();

    expect(answer.status).toBe(200);
    expect(isDrained).toBe(false);
    slack.finish();
    await draining;
    expect(slack.pending()).toBe(0);
  });

  it("work that never settles is left at drainTimeout: one deadline for the whole wait, then app.close", async () => {
    const slack = acknowledging("/slack");
    const { fake, server } = await serve({ webhooks: [slack.mount], drainTimeout: seconds(4) });
    await fetch(`${server.url}/slack`, { method: "POST", body: "A" });

    const closing = server.close();
    for (let i = 0; i < 5; i++) await turn();
    void fake.clock.advance(seconds(4));
    await closing;

    expect(slack.pending()).toBe(1);
    expect(fake.events).toEqual(["close undefined"]);
  });
});

describe("#1617 AC1: a second signal", () => {
  async function signalled(options: ServeAppHttpOptions = {}) {
    const before = process.listeners("SIGTERM");
    const { fake, server } = await serve({ ...options, handleSignals: true });
    const [handler] = process.listeners("SIGTERM").filter((each) => !before.includes(each));
    return {
      fake,
      server,
      listeners: () => process.listeners("SIGTERM").length - before.length,
      raise: () => handler?.("SIGTERM"),
    };
  }

  it("while app.close runs it finds the listener still there, and asks app.close to interrupt at once", async () => {
    const { fake, listeners, raise } = await signalled();
    const closed = deferred<undefined>();
    const asked: (number | undefined)[] = [];
    fake.app.close = (options) => {
      asked.push(options?.timeout);
      return closed.promise;
    };

    raise();
    await until(() => asked.length === 1);
    expect(listeners()).toBe(1);
    raise();
    await until(() => asked.length === 2);
    expect(asked).toEqual([undefined, seconds(0)]);
    expect(process.exitCode).toBeUndefined();

    closed.resolve(undefined);
    await until(() => process.exitCode === 0);
    expect(listeners()).toBe(0);
  });

  it.each([
    ["the requests in flight", {}],
    ["preStopDrainDelay", { preStopDrainDelay: seconds(5) }],
  ])(
    "while the drain waits for %s it cuts the wait, and app.close interrupts at once",
    async (_what, options) => {
      const { fake, server, raise } = await signalled({
        ...options,
        routes: [{ pathPrefix: "/slow", handler: () => undefined }],
      });
      const client = await connected(server, "GET /slow HTTP/1.1\r\nHost: x\r\n\r\n");
      await (await fetch(`${server.url}/livez`)).text();

      raise();
      for (let i = 0; i < 5; i++) await turn();
      expect(fake.events).toEqual([]);
      raise();
      await until(() => process.exitCode === 0);

      expect(fake.events).toEqual(["close 0"]);
      expect(client.received()).toBe("");
    },
  );

  it("a signal while a close() by hand runs is the first: it changes nothing of the close, and the process exits 0", async () => {
    const { fake, server, raise } = await signalled();

    const closing = server.close({ timeout: seconds(9) });
    raise();
    await closing;
    await turn();

    expect(fake.events).toEqual(["close 9000"]);
    expect(process.exitCode).toBe(0);
  });
});
