/**
 * #1617 AC1: `serveAppHttp` — it listens, and `close()` (or `SIGTERM`) stops it in order: `/readyz` is `503` at once, the
 * connections stay open for `preStopDrainDelay`, then no new connection and the idle ones closed, the requests in flight and
 * every `settled()` awaited — at most `drainTimeout`, then the rest cut —, and last `app.close(options)`.
 */
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, Server as NetServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveAppHttp } from "../../src/http/app-http-server.js";
import type { RunningAppHttpServer, ServeAppHttpOptions } from "../../src/http/app-http-types.js";
import { seconds } from "../../src/units/index.js";
import { fakeApp } from "./fixtures/fake-app.js";

const running: RunningAppHttpServer[] = [];
afterEach(async () => {
  // a server a test closed (and failed to close) answers its close again: cleanup is not the test's subject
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

/** A route whose response ends when `release()` is called, and that says when it arrived. */
function heldRoute() {
  let release: () => void = () => undefined;
  let arrived = false;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release: () => {
      release();
    },
    hasArrived: () => arrived,
    route: {
      pathPrefix: "/slow",
      handler: (_req: IncomingMessage, res: ServerResponse) => {
        arrived = true;
        void held.then(() => res.end("done"));
      },
    },
  };
}

describe("#1617 AC1: serveAppHttp", () => {
  it("listens on the given port and host, says where, and serves the probes", async () => {
    const { server } = await serve();

    const answer = await fetch(`${server.url}/livez`);

    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://localhost:${String(server.port)}`);
    expect(answer.status).toBe(200);
  });

  it("a port taken is a rejection of the listen, not an unhandled error", async () => {
    const { server } = await serve();

    await expect(
      serveAppHttp(fakeApp().app, { port: server.port, host: "127.0.0.1", handleSignals: false }),
    ).rejects.toThrow(/EADDRINUSE/u);
  });

  it("close() answers /readyz 503 at once, keeps accepting for preStopDrainDelay, then stops listening and closes the app", async () => {
    const { fake, server } = await serve({ preStopDrainDelay: seconds(5) });

    const closing = server.close({ timeout: seconds(10) });
    const during = await fetch(`${server.url}/readyz`);
    expect(during.status).toBe(503);
    expect(await during.json()).toMatchObject({ reason: "stopping" });
    expect(fake.events).toEqual([]);
    void fake.clock.advance(seconds(5));
    await closing;

    expect(fake.events).toEqual(["close 10000"]);
    await expect(fetch(`${server.url}/livez`)).rejects.toThrow();
  });

  it("app.close runs only after the request in flight ends, with the options as given, and the request is answered", async () => {
    const slow = heldRoute();
    const { fake, server } = await serve({ routes: [slow.route] });
    const answer = fetch(`${server.url}/slow`);
    await until(slow.hasArrived);

    const closing = server.close({ timeout: seconds(10) });
    await turn();
    await turn();
    expect(fake.events).toEqual([]);
    slow.release();
    await closing;

    expect(await (await answer).text()).toBe("done");
    expect(fake.events).toEqual(["close 10000"]);
  });

  it("app.close runs only after the settled() of a webhook, which the request's answer did not wait for", async () => {
    let settle: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const { fake, server } = await serve({
      webhooks: [
        {
          path: "/hooks/slack",
          listener: {
            kind: "raw-body",
            handle: () => Promise.resolve({ status: 200 }),
            settled: () => settled,
          },
        },
      ],
    });
    expect((await fetch(`${server.url}/hooks/slack`, { method: "POST", body: "x" })).status).toBe(
      200,
    );

    const closing = server.close();
    await turn();
    await turn();
    expect(fake.events).toEqual([]);
    settle();
    await closing;

    expect(fake.events).toEqual(["close undefined"]);
  });

  it("a request that never ends is cut when drainTimeout has run out, and app.close then has its own whole timeout", async () => {
    const slow = heldRoute();
    const { fake, server } = await serve({ routes: [slow.route], drainTimeout: seconds(4) });
    const answer = fetch(`${server.url}/slow`).catch((error: unknown) => error);
    await until(slow.hasArrived);

    const closing = server.close({ timeout: seconds(25) });
    await turn();
    void fake.clock.advance(seconds(3));
    await turn();
    expect(fake.events).toEqual([]);
    void fake.clock.advance(seconds(1));
    await closing;

    expect(await answer).toBeInstanceOf(Error);
    expect(fake.events).toEqual(["close 25000"]);
  });

  it("an open stream is cut at drainTimeout: app.close does not wait for its reader", async () => {
    const { fake, server } = await serve({
      drainTimeout: seconds(4),
      routes: [
        {
          pathPrefix: "/events",
          handler: (_req, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("data: 1\n\n");
          },
        },
      ],
    });
    const reader = (await fetch(`${server.url}/events`)).body?.getReader();
    await reader?.read();

    const closing = server.close();
    await turn();
    void fake.clock.advance(seconds(4));
    await closing;

    await expect(reader?.read()).rejects.toThrow();
    expect(fake.events).toEqual(["close undefined"]);
  });

  it("an endpoint mounted with no publicUrl is a warning: its card names localhost", async () => {
    class OrdersEndpoint {
      readonly unlisted = true;
    }
    const mount = { endpoint: OrdersEndpoint, base: "/a2a", allowAnonymous: true };
    const fake = fakeApp();

    // the fake application lists no endpoint: the mount is refused, after the warning
    await expect(serveAppHttp(fake.app, { port: 0, endpoints: [mount] })).rejects.toThrow();
    const named = fakeApp();
    await expect(
      serveAppHttp(named.app, { port: 0, endpoints: [mount], publicUrl: "https://a.example" }),
    ).rejects.toThrow();

    expect(fake.logged).toEqual([
      expect.objectContaining({
        level: "warn",
        code: "http.public-url-defaulted",
        message: expect.stringContaining("http://localhost"),
      }),
    ]);
    expect(named.logged).toEqual([]);
    expect((await serve()).fake.logged).toEqual([]);
  });

  it("an idle keep-alive connection does not hold close() back", async () => {
    const { fake, server } = await serve();
    await (await fetch(`${server.url}/livez`)).text();

    await server.close();

    expect(fake.events).toEqual(["close undefined"]);
  });

  it("close() twice is one close", async () => {
    const { fake, server } = await serve();

    const first = server.close();
    const second = server.close();
    await Promise.all([first, second]);

    expect(first).toBe(second);
    expect(fake.events).toEqual(["close undefined"]);
  });

  it("an app.close that fails rejects close()", async () => {
    const { fake, server } = await serve();
    fake.app.close = () => Promise.reject(new Error("the stores did not close"));

    await expect(server.close()).rejects.toThrow("the stores did not close");
  });

  it("defaults host to 0.0.0.0 and handleSignals to true, detaches the listen error handler, closes unasked sockets before the second wait, and cuts the deadline timer", async () => {
    const before = process.listeners("SIGTERM");
    let capturedHost: string | undefined;
    let errorListenersAfterListen = -1;
    const origListen = Object.getOwnPropertyDescriptor(NetServer.prototype, "listen")?.value as
      ((this: NetServer, port: number, host: string, cb?: () => void) => NetServer) | undefined;
    const listenSpy = vi.spyOn(NetServer.prototype, "listen").mockImplementation(function (
      this: NetServer,
      port?: unknown,
      host?: unknown,
      cb?: unknown,
    ) {
      if (typeof host === "string") capturedHost = host;
      const done = typeof cb === "function" ? (cb as () => void) : undefined;
      if (origListen === undefined) return this;
      return origListen.call(this, Number(port), "127.0.0.1", () => {
        done?.();
        errorListenersAfterListen = this.listenerCount("error");
      });
    });
    const fake = fakeApp();
    const sleepSignals: (AbortSignal | undefined)[] = [];
    const origSleep = fake.clock.sleep.bind(fake.clock);
    vi.spyOn(fake.clock, "sleep").mockImplementation((delay, signal) => {
      sleepSignals.push(signal);
      return origSleep(delay, signal);
    });
    let server: RunningAppHttpServer | undefined;
    try {
      server = await serveAppHttp(fake.app, { port: 0 });
      running.push(server);
      expect(capturedHost).toBe("0.0.0.0");
      expect(errorListenersAfterListen).toBe(0);
      expect(process.listeners("SIGTERM").length).toBe(before.length + 1);
      await server.close();
      expect(sleepSignals).toHaveLength(1);
      expect(sleepSignals[0]?.aborted).toBe(true);
    } finally {
      listenSpy.mockRestore();
    }

    // closeUnasked runs between the two waitIdle calls, before finally { connections.cut() }
    let calls = 0;
    let secondEntered: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      secondEntered = resolve;
    });
    let releaseSecond: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const unaskedWorld = await serve({
      routes: [
        {
          pathPrefix: "/r",
          handler: () => undefined,
          settled: () => {
            calls += 1;
            if (calls === 1) return Promise.resolve();
            secondEntered();
            return held;
          },
        },
      ],
    });
    const socket = connect(unaskedWorld.server.port, "127.0.0.1");
    await new Promise<void>((resolve) => {
      socket.once("connect", resolve);
    });
    await (await fetch(`${unaskedWorld.server.url}/livez`)).text();
    const closing = unaskedWorld.server.close();
    await entered;
    await new Promise<void>((resolve) => {
      if (socket.destroyed) resolve();
      else socket.once("close", resolve);
    });
    expect(socket.destroyed).toBe(true);
    releaseSecond();
    await closing;
  });
});

describe("#1617 AC1: SIGTERM and SIGINT", () => {
  const listenersOf = (signal: "SIGTERM" | "SIGINT"): readonly NodeJS.SignalsListener[] =>
    process.listeners(signal);
  const newOf = (
    signal: "SIGTERM" | "SIGINT",
    before: readonly NodeJS.SignalsListener[],
  ): NodeJS.SignalsListener[] => listenersOf(signal).filter((each) => !before.includes(each));

  it("are handled once by default: the signal closes the server, then the process exits 0", async () => {
    const before = listenersOf("SIGTERM");
    const { fake } = await serve({ handleSignals: true });
    const [handler] = newOf("SIGTERM", before);

    handler?.("SIGTERM");
    await until(() => fake.events.length > 0);
    await turn();

    expect(fake.events).toEqual(["close undefined"]);
    expect(newOf("SIGTERM", before)).toEqual([]);
    expect(process.exitCode).toBe(0);
  });

  it("SIGTERM exits 1 when drainTimeout cuts the drain short", async () => {
    const before = listenersOf("SIGTERM");
    const slow = heldRoute();
    const { fake, server } = await serve({
      handleSignals: true,
      drainTimeout: seconds(2),
      routes: [slow.route],
    });
    const pending = fetch(`${server.url}/slow`).catch((error: unknown) => error);
    await until(slow.hasArrived);
    const [handler] = newOf("SIGTERM", before);

    handler?.("SIGTERM");
    await turn();
    void fake.clock.advance(seconds(2));
    await until(() => process.exitCode !== undefined);
    await pending;
    slow.release();

    expect(process.exitCode).toBe(1);
    expect(fake.events).toEqual(["close undefined"]);
  });

  it("SIGINT is handled the same, and a close that fails exits 1", async () => {
    const before = listenersOf("SIGINT");
    const { fake } = await serve({ handleSignals: true });
    fake.app.close = () => Promise.reject(new RangeError("secret-detail"));
    const [handler] = newOf("SIGINT", before);

    handler?.("SIGINT");
    await until(() => process.exitCode === 1);

    expect(process.exitCode).toBe(1);
    expect(fake.logged).toEqual([
      expect.objectContaining({
        level: "error",
        code: "http.close-failed",
        message: "the application did not close cleanly: RangeError",
      }),
    ]);
  });

  it("handleSignals: false leaves the process's handlers alone", async () => {
    const before = [listenersOf("SIGTERM"), listenersOf("SIGINT")];

    await serve({ handleSignals: false });

    expect([listenersOf("SIGTERM"), listenersOf("SIGINT")]).toEqual(before);
  });

  it("a close() by hand takes the handlers off", async () => {
    const before = [listenersOf("SIGTERM"), listenersOf("SIGINT")];
    const { server } = await serve({ handleSignals: true });
    expect(listenersOf("SIGTERM")).toHaveLength((before[0]?.length ?? 0) + 1);
    expect(listenersOf("SIGINT")).toHaveLength((before[1]?.length ?? 0) + 1);

    await server.close();

    expect([listenersOf("SIGTERM"), listenersOf("SIGINT")]).toEqual(before);
  });

  it.each([
    ["a target with a second slash first", "//livez", 400],
    ["a target that is no path", "livez", 400],
    ["a dot segment the URL parser would resolve", "/a/../livez", 400],
    ["an encoded dot segment", "/%2e%2e/livez", 400],
    ["a path with a query", "/livez?next=/admin", 200],
    ["a path whose query holds a path", "/nowhere?/livez", 404],
  ])(
    "%s: the route is the literal path before the query (%s is %i)",
    async (_name, target, status) => {
      const { server } = await serve();

      const answered = await new Promise<number>((resolve, reject) => {
        request({ host: "127.0.0.1", port: server.port, path: target }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
          .on("error", reject)
          .end();
      });

      expect(answered).toBe(status);
    },
  );
});
