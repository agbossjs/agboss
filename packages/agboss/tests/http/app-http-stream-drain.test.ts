/**
 * #1617: the framework's own resumable streams at a drain — closed with a retry hint once the server no longer listens, and no
 * reason for the exit code 1: the client goes on from its last event on another instance. An ordinary answer is still waited
 * for, and one that is cut still counts.
 */
import { connect, type Socket } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { AnyTenantApp } from "../../src/app/types.js";
import { createAppHttpHandler } from "../../src/http/app-http-handler.js";
import { serveAppHttp } from "../../src/http/app-http-server.js";
import type { RunningAppHttpServer, ServeAppHttpOptions } from "../../src/http/app-http-types.js";
import { executionSseResponse, writeExecutionSse } from "../../src/http/execution-sse.js";
import {
  afterDrainGrace,
  cutAfterDrain,
  isEndedByDrain,
  RETRY_FRAME,
  SSE_CLOSE_GRACE,
  streamDrainOf,
} from "../../src/http/stream-drain.js";
import { EventEmitter } from "node:events";
import type { SequencedExecutionEvent } from "../../src/infrastructure/execution-stream.repository.js";
import { delta, TREE } from "../../src/testing/contracts/execution-stream-data.js";
import { seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { deferred } from "./fixtures/deferred.js";
import { fakeApp } from "./fixtures/fake-app.js";

const RETRY = "retry: 1000\n\n";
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

const event = (sequence: number, text = "x"): SequencedExecutionEvent => ({
  ...delta(TREE, text),
  sequence,
});

/** An application whose every stream gives `events` and then only waits, until its watch is told to stop. */
function streamingApp(events: readonly SequencedExecutionEvent[]) {
  const fake = fakeApp();
  const watch = { isStopped: false, after: [] as (number | undefined)[] };
  Object.assign(fake.app, {
    watchExecution: async function* (
      _id: string,
      options: { readonly signal: AbortSignal; readonly afterSequence?: number },
    ) {
      watch.after.push(options.afterSequence);
      for (const one of events) if (one.sequence > (options.afterSequence ?? 0)) yield one;
      await new Promise<void>((resolve) => {
        if (options.signal.aborted) resolve();
        options.signal.addEventListener("abort", () => {
          resolve();
        });
      });
      watch.isStopped = true;
    },
  });
  return { ...fake, watch, streams: asFixture<AnyTenantApp>(fake.app) };
}

const streamRoute = (app: AnyTenantApp) => ({
  pathPrefix: "/stream",
  handler: (req: IncomingMessage, res: ServerResponse) => writeExecutionSse(app, "run-1", req, res),
});

async function serve(
  world: ReturnType<typeof streamingApp>,
  options: ServeAppHttpOptions = {},
): Promise<RunningAppHttpServer> {
  const server = await serveAppHttp(world.app, {
    port: 0,
    host: "127.0.0.1",
    handleSignals: false,
    drainTimeout: seconds(10),
    routes: [streamRoute(world.streams)],
    ...options,
  });
  running.push(server);
  return server;
}

/** A client of one stream: what it was sent, and whether its connection ended by itself. */
function client(port: number, path = "/stream") {
  const socket = connect(port, "127.0.0.1");
  sockets.push(socket);
  const seen = { text: "", isEnded: false, isRefused: false };
  socket.on("data", (chunk: Buffer) => {
    seen.text += chunk.toString("utf8");
  });
  socket.once("end", () => {
    seen.isEnded = true;
  });
  socket.once("error", () => {
    seen.isRefused = true;
  });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: test\r\n\r\n`);
  return { socket, seen };
}

const codesOf = (world: ReturnType<typeof streamingApp>): string[] =>
  world.logged.map((entry) => entry.code);

describe("#1617: a resumable stream at a drain", () => {
  it("is closed whole with a retry hint at once, its watch stopped, and the drain is not cut short", async () => {
    const world = streamingApp([event(1), event(2)]);
    const server = await serve(world);
    const { seen } = client(server.port);
    await until(() => seen.text.includes("id: 2"));

    await server.close();
    await until(() => seen.isEnded);

    // the hint is its last frame, and the chunked body has its end
    expect(seen.text.split(RETRY)).toHaveLength(3);
    expect(seen.text.endsWith("\r\n0\r\n\r\n")).toBe(true);
    expect(world.watch.isStopped).toBe(true);
    expect(codesOf(world)).not.toContain("http.drain-cut-short");
    expect(world.events).toEqual(["close undefined"]);
  });

  it("is closed after preStopDrainDelay, when nothing listens any more: a client that reconnects at once cannot meet this instance", async () => {
    const world = streamingApp([event(1)]);
    const server = await serve(world, { preStopDrainDelay: seconds(5) });
    const { seen } = client(server.port);
    await until(() => seen.text.includes("id: 1"));

    const closing = server.close();
    for (let at = 0; at < 20; at += 1) await turn();
    expect(seen.isEnded).toBe(false);
    void world.clock.advance(seconds(5));
    await until(() => seen.isEnded);
    const again = client(server.port).seen;
    await until(() => again.isRefused);
    await closing;

    expect(again.text).toBe("");
    expect(world.watch.after).toEqual([undefined]);
  });

  it("a store that does not answer the read under way holds neither the end of the stream nor the drain", async () => {
    const world = streamingApp([]);
    const hung = { reads: 0 };
    Object.assign(world.app, {
      watchExecution: async function* () {
        yield event(1);
        hung.reads += 1;
        await new Promise<never>(() => undefined);
      },
    });
    const server = await serve(world);
    const { seen } = client(server.port);
    await until(() => seen.text.includes("id: 1") && hung.reads === 1);

    await server.close();
    await until(() => seen.isEnded);

    expect(seen.text.endsWith("\r\n0\r\n\r\n")).toBe(true);
    expect(codesOf(world)).not.toContain("http.drain-cut-short");
  });

  it("a reader that takes nothing is cut after the grace, well before the deadline, and does not count either", async () => {
    const world = streamingApp([event(1), event(2, "z".repeat(24_000_000))]);
    const server = await serve(world);
    const { socket, seen } = client(server.port);
    await until(() => seen.text.includes("id: 1"));
    socket.pause();
    let isClosed = false;

    const closing = server.close().then(() => {
      isClosed = true;
    });
    for (let at = 0; at < 20; at += 1) await turn();
    expect(isClosed).toBe(false);
    void world.clock.advance(SSE_CLOSE_GRACE);
    await closing;

    expect(codesOf(world)).not.toContain("http.drain-cut-short");
  });

  it("an ordinary answer beside it is still waited for, and one that is cut still counts", async () => {
    const world = streamingApp([event(1)]);
    const work = deferred<undefined>();
    let isAsked = false;
    const slow = {
      pathPrefix: "/slow",
      handler: async (_req: IncomingMessage, res: ServerResponse) => {
        isAsked = true;
        await work.promise;
        res.end("done");
      },
    };
    const server = await serve(world, { routes: [streamRoute(world.streams), slow] });
    const { seen } = client(server.port);
    await until(() => seen.text.includes("id: 1"));
    client(server.port, "/slow");
    await until(() => isAsked);

    const closing = server.close();
    await until(() => seen.isEnded);
    expect(world.events).toEqual([]);
    void world.clock.advance(seconds(10));
    await closing;
    work.resolve(undefined);

    expect(codesOf(world)).toContain("http.drain-cut-short");
  });

  it("the Fetch response ends the same way, and `drain()` of a handler on a server of your own closes both", async () => {
    const world = streamingApp([event(1)]);
    const handler = createAppHttpHandler(world.app, { routes: [streamRoute(world.streams)] });
    const own = await executionSseResponse(world.streams, "run-1", new Request("http://x/y"));
    const served = await handler.fetch(new Request("http://x/stream"));
    const texts = Promise.all([own.text(), served.text()]);
    await turn();

    await handler.drain();

    for (const text of await texts) {
      expect(text.startsWith(`${RETRY}id: 1\n`)).toBe(true);
      expect(text.endsWith(RETRY)).toBe(true);
    }
    // one asked for later, on a server that still listens: opened and closed with the hint, never an error answer,
    // after which an EventSource would not come back
    const later = await handler.fetch(new Request("http://x/stream"));
    expect(later.status).toBe(200);
    expect((await later.text()).replaceAll(RETRY, "")).toBe("");
  });

  it("a Fetch response nobody reads is ended after the grace", async () => {
    const world = streamingApp([event(1)]);
    const handler = createAppHttpHandler(world.app);
    const unread = await executionSseResponse(world.streams, "run-1", new Request("http://x/y"));
    await handler.drain();

    void world.clock.advance(SSE_CLOSE_GRACE);
    await turn();

    await expect(unread.text()).rejects.toThrow("the instance is stopping");
  });

  it("the drain of one instance leaves the streams of another alone", async () => {
    const [first, second] = [streamingApp([event(1)]), streamingApp([event(1)])];
    await createAppHttpHandler(first.app).drain();

    expect(streamDrainOf(first.app).aborted).toBe(true);
    expect(streamDrainOf(second.app).aborted).toBe(false);
  });

  it("isEndedByDrain ends immediately with retry hint when already draining, and cuts unfinished responses after grace otherwise", async () => {
    const { clock } = fakeApp();
    const ended: { status?: number; headers?: Record<string, string>; body?: string } = {};
    const draining = new AbortController();
    draining.abort();
    const drainingRes = {
      writeHead(status: number, headers: Record<string, string>) {
        ended.status = status;
        ended.headers = headers;
      },
      end(body: string) {
        ended.body = body;
      },
    };
    expect(isEndedByDrain(draining.signal, clock, asFixture<ServerResponse>(drainingRes))).toBe(
      true,
    );
    expect(ended).toEqual({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      body: RETRY_FRAME,
    });

    // not draining yet: closing the response detaches the drain listener
    const live = new AbortController();
    let destroyed = 0;
    const emitter = Object.assign(new EventEmitter(), {
      writableFinished: false,
      destroy() {
        destroyed += 1;
      },
    });
    expect(isEndedByDrain(live.signal, clock, asFixture<ServerResponse>(emitter))).toBe(false);
    emitter.emit("close");
    live.abort();
    await clock.advance(SSE_CLOSE_GRACE);
    expect(destroyed).toBe(0);

    // a response already writableFinished is not destroyed when the grace elapses
    const finished = new AbortController();
    let finishedDestroyed = 0;
    const finishedRes = Object.assign(new EventEmitter(), {
      writableFinished: true,
      destroy() {
        finishedDestroyed += 1;
      },
    });
    cutAfterDrain(finished.signal, clock, asFixture<ServerResponse>(finishedRes));
    finished.abort();
    await clock.advance(SSE_CLOSE_GRACE);
    expect(finishedDestroyed).toBe(0);

    // afterDrainGrace called when already aborted triggers after SSE_CLOSE_GRACE; and fires only once
    let calls = 0;
    const already = new AbortController();
    already.abort();
    afterDrainGrace(already.signal, clock, () => {
      calls += 1;
    });
    await clock.advance(SSE_CLOSE_GRACE);
    expect(calls).toBe(1);

    // listener registered with { once: true } and detached by returned cleanup
    const detaching = new AbortController();
    let detachedCalls = 0;
    const detach = afterDrainGrace(detaching.signal, clock, () => {
      detachedCalls += 1;
    });
    detach();
    detaching.abort();
    await clock.advance(SSE_CLOSE_GRACE);
    expect(detachedCalls).toBe(0);

    // listener uses { once: true } so repeated abort events fire the callback only once
    const target = new EventTarget();
    let repeatedCalls = 0;
    afterDrainGrace(
      asFixture<AbortSignal>(Object.assign(target, { aborted: false })),
      clock,
      () => {
        repeatedCalls += 1;
      },
    );
    target.dispatchEvent(new Event("abort"));
    target.dispatchEvent(new Event("abort"));
    await clock.advance(SSE_CLOSE_GRACE);
    expect(repeatedCalls).toBe(1);
  });
});
