/**
 * #1617 AC1: the drain — `/readyz` is `503` from its first moment, `preStopDrainDelay` is waited on the clock, then every
 * request in flight and every `settled()` of a mount, at most the timeout; a request that comes during it is served.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { createAppHttpHandler } from "../../src/http/app-http-handler.js";
import type { AppHttpOptions } from "../../src/http/app-http-types.js";
import { seconds } from "../../src/units/index.js";
import { fakeApp } from "./fixtures/fake-app.js";

const get = (path: string): Request => new Request(`http://adapter.test${path}`);

/** A promise and the hand that settles it. */
function gate(): { readonly promise: Promise<void>; open(): void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** A tick of the macrotask queue: what a settled promise chain needs to have run. */
const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

function adapter(options: AppHttpOptions = {}) {
  const fake = fakeApp();
  return { fake, handler: createAppHttpHandler(fake.app, options) };
}

/** A route whose response ends when `held` opens. */
const heldRoute = (held: Promise<void>) => ({
  pathPrefix: "/slow",
  handler: (_req: IncomingMessage, res: ServerResponse) => {
    void held.then(() => res.end("done"));
  },
});

describe("#1617 AC1: the drain", () => {
  it("/readyz is 503 with the reason stopping the moment the drain begins, and /livez stays 200", async () => {
    const { fake, handler } = adapter();
    const asked: string[] = [];
    fake.app.checkReadiness = () => {
      asked.push("readiness");
      return Promise.reject(new Error("a store must not be asked while stopping"));
    };

    const draining = handler.drain();
    const answer = await handler.fetch(get("/readyz"));

    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({
      status: "unhealthy",
      reason: "stopping",
      isAlive: true,
      isBusy: false,
      isReady: false,
    });
    expect(asked).toEqual([]);
    expect((await handler.fetch(get("/livez"))).status).toBe(200);
    await draining;
  });

  it("waits preStopDrainDelay on the clock, not before", async () => {
    const { fake, handler } = adapter({ preStopDrainDelay: seconds(5) });
    let isDrained = false;

    const draining = handler.drain().then(() => {
      isDrained = true;
    });
    await turn();
    void fake.clock.advance(seconds(4));
    await turn();
    expect(isDrained).toBe(false);
    void fake.clock.advance(seconds(1));
    await draining;

    expect(isDrained).toBe(true);
  });

  it("waits for a request in flight, and ends when it does", async () => {
    const held = gate();
    const { handler } = adapter({ routes: [heldRoute(held.promise)] });
    const answer = handler.fetch(get("/slow"));
    await turn();
    let isDrained = false;

    const draining = handler.drain().then(() => {
      isDrained = true;
    });
    await turn();
    expect(isDrained).toBe(false);
    held.open();
    await draining;

    expect(await (await answer).text()).toBe("done");
  });

  it("waits for the settled() of a webhook, a route and the control plane — also when no request is in flight", async () => {
    const hooks = [gate(), gate(), gate()];
    const { handler } = adapter({
      webhooks: [
        {
          path: "/h",
          listener: {
            handler: () => undefined,
            settled: () => hooks[0]?.promise ?? Promise.resolve(),
          },
        },
      ],
      routes: [
        {
          pathPrefix: "/r",
          handler: () => undefined,
          settled: () => hooks[1]?.promise ?? Promise.resolve(),
        },
      ],
      controlPlane: {
        listener: {
          handler: () => undefined,
          settled: () => hooks[2]?.promise ?? Promise.resolve(),
        },
      },
    });
    let isDrained = false;

    const draining = handler.drain().then(() => {
      isDrained = true;
    });
    for (const hook of hooks) {
      await turn();
      expect(isDrained).toBe(false);
      hook.open();
    }
    await draining;

    expect(isDrained).toBe(true);
  });

  it("a settled() that rejects does not stop the drain, and is logged by its class", async () => {
    const { fake, handler } = adapter({
      routes: [
        {
          pathPrefix: "/r",
          handler: () => undefined,
          settled: () => Promise.reject(new RangeError("secret-detail")),
        },
      ],
    });

    await handler.drain();

    expect(fake.logged.map((entry) => entry.message)).toEqual([
      "the HTTP adapter failed to serve a request: RangeError",
    ]);
  });

  it("a request that begins during the drain is waited for too, and answered", async () => {
    const held = gate();
    const { handler } = adapter({ routes: [heldRoute(held.promise)] });
    const draining = handler.drain();
    await turn();

    const late = handler.fetch(get("/slow"));
    await turn();
    held.open();
    await draining;

    expect((await late).status).toBe(200);
  });

  it("is bounded by the timeout: a request that never ends is left, the drain ends when the clock has run out", async () => {
    const { fake, handler } = adapter({ routes: [heldRoute(new Promise(() => undefined))] });
    void handler.fetch(get("/slow"));
    await turn();
    let isDrained = false;

    const draining = handler.drain({ timeout: seconds(10) }).then(() => {
      isDrained = true;
    });
    await turn();
    void fake.clock.advance(seconds(9));
    await turn();
    expect(isDrained).toBe(false);
    void fake.clock.advance(seconds(1));
    await draining;

    expect(isDrained).toBe(true);
  });

  it("the timeout is seconds(25) when none is given, as app.close's", async () => {
    const { fake, handler } = adapter({ routes: [heldRoute(new Promise(() => undefined))] });
    void handler.fetch(get("/slow"));
    await turn();
    let isDrained = false;

    const draining = handler.drain().then(() => {
      isDrained = true;
    });
    await turn();
    void fake.clock.advance(seconds(24));
    await turn();
    expect(isDrained).toBe(false);
    void fake.clock.advance(seconds(1));
    await draining;

    expect(isDrained).toBe(true);
  });
});
