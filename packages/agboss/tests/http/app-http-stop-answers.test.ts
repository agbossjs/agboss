/**
 * #1617 AC1: an answer still on its way out when the stop begins is whole — a raw body, a node handler's, a stream, the ones of a
 * kept-alive connection — however slowly the client reads; one a client never reads is cut at the deadline and no sooner.
 */
import { connect, type Socket } from "node:net";
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it } from "vitest";
import { serveAppHttp } from "../../src/http/app-http-server.js";
import type { RunningAppHttpServer, ServeAppHttpOptions } from "../../src/http/app-http-types.js";
import { seconds } from "../../src/units/index.js";
import { deferred } from "./fixtures/deferred.js";
import { fakeApp } from "./fixtures/fake-app.js";

/** More than the buffers of a socket and its client hold together. */
const SIZE = 24_000_000;
const BIG = "z".repeat(SIZE);

const running: RunningAppHttpServer[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.allSettled(running.splice(0).map((server) => server.close()));
});

const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });
async function until(done: () => boolean): Promise<void> {
  while (!done()) await turn();
}

/** An answer in 24 chunks, each given when the last was taken; the client may go away meanwhile. */
const streamed = (res: ServerResponse): Promise<void> =>
  pipeline(
    Readable.from(Array.from({ length: 24 }, () => Buffer.alloc(SIZE / 24, "z"))),
    res,
  ).catch(() => undefined);

async function serve() {
  let given = 0;
  const work = deferred<undefined>();
  const said = (): void => {
    given += 1;
  };
  const fake = fakeApp();
  const options: ServeAppHttpOptions = {
    port: 0,
    host: "127.0.0.1",
    handleSignals: false,
    drainTimeout: seconds(10),
    webhooks: [
      {
        path: "/raw",
        listener: {
          kind: "raw-body",
          handle: () => {
            said();
            return Promise.resolve({ status: 200, body: BIG });
          },
        },
      },
    ],
    routes: [
      {
        pathPrefix: "/slow",
        handler: async (_req, res) => {
          said();
          await work.promise;
          res.end("done");
        },
      },
      {
        pathPrefix: "/node",
        handler: (_req, res) => {
          res.writeHead(200, { "content-length": SIZE }).end(BIG);
          said();
        },
      },
      {
        pathPrefix: "/stream",
        handler: (_req, res) => {
          said();
          res.writeHead(200, { "content-length": SIZE });
          return streamed(res);
        },
      },
    ],
  };
  const server = await serveAppHttp(fake.app, options);
  running.push(server);
  return {
    fake,
    server,
    work: {
      resolve: () => {
        work.resolve(undefined);
      },
    },
    given: () => given,
  };
}

const requestTo = (path: string): string =>
  `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\n\r\nA`;

/** A connection that reads nothing until it is told to, then all there is. */
async function lazyClient(server: RunningAppHttpServer, first: string) {
  const socket = connect(server.port, "127.0.0.1");
  sockets.push(socket);
  let bytes = 0;
  let head = "";
  let isEnded = false;
  socket.on("error", () => undefined);
  socket.on("close", () => {
    isEnded = true;
  });
  await new Promise<void>((resolve) => {
    socket.once("connect", resolve);
  });
  socket.pause();
  socket.write(first);
  return {
    socket,
    read: async (): Promise<{
      readonly bytes: number;
      readonly heads: number;
      readonly closes: number;
    }> => {
      let heads = 0;
      let closes = 0;
      socket.on("data", (chunk: Buffer) => {
        const text = head + chunk.toString("latin1");
        heads += text.split("HTTP/1.1 200").length - 1;
        closes +=
          (chunk.length < 65_536 ? chunk.toString("latin1").split("Connection: close").length : 1) -
          1;
        head = text.slice(-11);
        bytes += chunk.length;
      });
      socket.resume();
      await until(() => isEnded);
      return { bytes, heads, closes };
    },
    isEnded: () => isEnded,
  };
}

describe("#1617 AC1: an answer being sent when the stop begins", () => {
  it.each(["/raw", "/node", "/stream"])(
    "%s: the client gets every byte, then app.close begins",
    async (path) => {
      const { fake, server, given } = await serve();
      const client = await lazyClient(server, requestTo(path));
      await until(() => given() === 1);
      await turn();

      const closing = server.close();
      for (let i = 0; i < 20; i++) await turn();
      // the sweep of the idle connections passes over it too
      void fake.clock.advance(seconds(1));
      for (let i = 0; i < 20; i++) await turn();
      expect(fake.events).toEqual([]);
      const { bytes } = await client.read();
      await closing;

      expect(bytes).toBeGreaterThan(SIZE);
      expect(fake.events).toEqual(["close undefined"]);
    },
  );

  it("the second request of a kept-alive connection, behind an answer still being sent, is answered whole too", async () => {
    const { fake, server, given } = await serve();
    const client = await lazyClient(server, requestTo("/node") + requestTo("/raw"));
    await until(() => given() === 2);

    const closing = server.close();
    for (let i = 0; i < 20; i++) await turn();
    const { bytes, heads } = await client.read();
    await closing;

    expect(heads).toBe(2);
    expect(bytes).toBeGreaterThan(2 * SIZE);
    expect(fake.events).toEqual(["close undefined"]);
  });

  it("a connection whose first answer is whole and whose second is being sent is not idle", async () => {
    const { server, given } = await serve();
    const client = await lazyClient(server, "GET /livez HTTP/1.1\r\nHost: x\r\n\r\n");
    await (await fetch(`${server.url}/livez`)).text();
    client.socket.write(requestTo("/node"));
    await until(() => given() === 1);

    const closing = server.close();
    const { bytes, heads } = await client.read();
    await closing;

    expect(heads).toBe(2);
    expect(bytes).toBeGreaterThan(SIZE);
  });

  it("a request sent behind one still being worked on is answered: only the last answer of the connection closes it", async () => {
    const { server, given, work } = await serve();
    const client = await lazyClient(server, requestTo("/slow"));
    await until(() => given() === 1);
    const closing = server.close();
    client.socket.write(requestTo("/slow"));
    await until(() => given() === 2);
    work.resolve();
    const { heads, closes } = await client.read();
    await closing;

    expect([heads, closes]).toEqual([2, 1]);
  });

  it("a client that hangs up with a request behind the one being sent holds nothing back", async () => {
    const { fake, server, given } = await serve();
    const client = await lazyClient(server, requestTo("/node") + requestTo("/raw"));
    await until(() => given() === 2);
    const closing = server.close();
    client.socket.destroy();
    await closing;

    expect(fake.events).toEqual(["close undefined"]);
    expect(fake.logged).toEqual([]);
  });

  it("a client that never reads is cut at drainTimeout, no sooner, and app.close begins", async () => {
    const { fake, server, given } = await serve();
    await lazyClient(server, requestTo("/node"));
    await until(() => given() === 1);

    const closing = server.close();
    for (let i = 0; i < 20; i++) await turn();
    void fake.clock.advance(seconds(9));
    for (let i = 0; i < 20; i++) await turn();
    expect(fake.events).toEqual([]);
    void fake.clock.advance(seconds(1));
    await closing;

    expect(fake.events).toEqual(["close undefined"]);
    expect(fake.logged).toEqual([
      expect.objectContaining({ level: "warn", code: "http.drain-cut-short" }),
    ]);
  });
});
