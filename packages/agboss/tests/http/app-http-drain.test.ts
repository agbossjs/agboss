/**
 * #1617 AC1: the drain — `/readyz` is `503` from its first moment, `preStopDrainDelay` is waited on the clock, then every
 * request in flight and every `settled()` of a mount, all of it at most `drainTimeout`; a request that comes during it is served.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createAppHttpHandler } from "../../src/http/app-http-handler.js";
import type { AppHttpOptions } from "../../src/http/app-http-types.js";
import { deadlineOf, DEFAULT_DRAIN_TIMEOUT, idle } from "../../src/http/app-http-drain.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { days, ms, seconds } from "../../src/units/index.js";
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
            kind: "node-http",
            handle: () => undefined,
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

  it("idle loops again when a request begins during settled() or remains inFlight", async () => {
    const failed: unknown[] = [];
    let begun = 0;
    let passes = 0;
    await idle({
      inFlight: new Set(),
      begun: () => begun,
      settled: [
        () => {
          passes += 1;
          if (passes === 1) begun += 1;
          return Promise.resolve();
        },
      ],
      failed: (error) => failed.push(error),
    });
    expect(passes).toBe(2);
    expect(failed).toEqual([]);

    const stuck = gate();
    const inFlight = new Set<Promise<void>>([stuck.promise]);
    let inFlightPasses = 0;
    const draining = idle({
      inFlight,
      begun: () => 0,
      settled: [
        () => {
          inFlightPasses += 1;
          if (inFlightPasses === 1) {
            const added = Promise.resolve().then(() => undefined);
            inFlight.add(added);
            // clear only after idle's second pass starts awaiting Promise.all([...inFlight])
            return Promise.resolve();
          }
          inFlight.clear();
          return Promise.resolve();
        },
      ],
      failed: (error) => failed.push(error),
    });
    stuck.open();
    await draining;
    expect(inFlightPasses).toBe(2);
    expect(failed).toEqual([]);

    // deadlineOf.within resolves false on timeout
    const { clock } = fakeApp();
    const deadline = deadlineOf(clock, seconds(1));
    const waited = deadline.within(new Promise<void>(() => undefined));
    void clock.advance(seconds(1));
    expect(await waited).toBe(false);
  });

  it("a settled() that rejects does not stop the drain, is logged by its class, and does not notify onError without a request", async () => {
    const onError = vi.fn();
    const { fake, handler } = adapter({
      onError,
      routes: [
        {
          pathPrefix: "/r",
          handler: () => undefined,
          settled: () => Promise.reject(new RangeError("secret-detail")),
        },
      ],
    });
    const sleepSignals: (AbortSignal | undefined)[] = [];
    const origSleep = fake.clock.sleep.bind(fake.clock);
    vi.spyOn(fake.clock, "sleep").mockImplementation((delay, signal) => {
      sleepSignals.push(signal);
      return origSleep(delay, signal);
    });

    await handler.drain();

    expect(fake.logged.map((entry) => entry.message)).toEqual([
      "the HTTP adapter failed to serve a request: RangeError",
    ]);
    expect(onError).not.toHaveBeenCalled();
    expect(sleepSignals).toHaveLength(1);
    expect(sleepSignals[0]?.aborted).toBe(true);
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

  /** What `drain()` of `options` takes while a request never ends: whether it ended after each step of the clock. */
  async function drainedAfter(options: AppHttpOptions, ...steps: number[]): Promise<boolean[]> {
    const { fake, handler } = adapter({
      ...options,
      routes: [heldRoute(new Promise(() => undefined))],
    });
    void handler.fetch(get("/slow"));
    await turn();
    let isDrained = false;
    void handler.drain().then(() => {
      isDrained = true;
    });
    const seen: boolean[] = [];
    for (const step of steps) {
      await turn();
      void fake.clock.advance(seconds(step));
      await turn();
      seen.push(isDrained);
    }
    return seen;
  }

  it("is bounded by drainTimeout: a request that never ends is left, the drain ends when the clock has run out", async () => {
    expect(await drainedAfter({ drainTimeout: seconds(20) }, 19, 1)).toEqual([false, true]);
  });

  it("the bound is DEFAULT_DRAIN_TIMEOUT when none is given: what `agboss deploy` counts with", async () => {
    expect(DEFAULT_DRAIN_TIMEOUT).toBe(seconds(10));
    expect(await drainedAfter({}, 9, 1)).toEqual([false, true]);
  });

  it("preStopDrainDelay is part of drainTimeout, not beside it", async () => {
    const options = { preStopDrainDelay: seconds(4), drainTimeout: seconds(10) };

    expect(await drainedAfter(options, 4, 5, 1)).toEqual([false, false, true]);
  });

  it.each([
    [{ preStopDrainDelay: seconds(10) }, "preStopDrainDelay is 10000 ms"],
    [{ preStopDrainDelay: seconds(6), drainTimeout: seconds(5) }, "is 5000 ms"],
  ])("a preStopDrainDelay that leaves the requests nothing is refused: %o", (options, text) => {
    expect(() => adapter(options)).toThrow(ConfigError.Option);
    expect(() => adapter(options)).toThrow(text);
  });

  it("a delay just under the bound is taken, and so is a drainTimeout of zero: cut at once", async () => {
    expect(() =>
      adapter({ preStopDrainDelay: ms(9_999), drainTimeout: seconds(10) }),
    ).not.toThrow();
    expect(await drainedAfter({ drainTimeout: seconds(0) }, 0)).toEqual([true]);
  });

  it.each(["drainTimeout", "preStopDrainDelay"])(
    "a %s no timer holds is refused by name",
    (field) => {
      expect(() => adapter({ [field]: days(2) })).toThrow(ConfigError.Unit);
      expect(() => adapter({ [field]: days(2) })).toThrow(field);
    },
  );

  it("a settled() that throws is one that rejects: the drain goes on", async () => {
    const { fake, handler } = adapter({
      routes: [
        {
          pathPrefix: "/r",
          handler: () => undefined,
          settled: () => {
            throw new RangeError("x");
          },
        },
      ],
    });

    await handler.drain();

    expect(fake.logged).toHaveLength(1);
  });
});
