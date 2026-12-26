/**
 * #1665 (Q6, AC3): the model calls of a shadow run give way to live traffic — a shadow call never waits for room, is shed once
 * the provider is 80 % busy or has less than 20 % of its minute left, at the first 429 (sent once, never again) and while the
 * breaker is not closed; and nothing a shadow meets slows down, trips or closes anything for the live calls.
 */
import { describe, expect, it, vi } from "vitest";
import { inShadowRun, type ShadowRun } from "../../src/experiments/shadow-run.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { runModelCall } from "../../src/models/calls/attempt-runner.js";
import type { Attempt, AttemptCarrier } from "../../src/models/calls/model-call.js";
import type { ProviderGate } from "../../src/models/calls/provider-gate.js";
import {
  CircuitBreakerPolicy,
  ModelFailure,
  RateLimitPolicy,
  RetryPolicy,
} from "../../src/models/index.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { instanceCalls } from "./gateway.js";

const live = { tenantId: "t1", weight: 1, signal: undefined };

const PROVIDER = "shadowed-model-provider";

function setUp(policy: Parameters<typeof RateLimitPolicy.of>[0]) {
  const clock = new VirtualClock();
  const calls = instanceCalls(clock, new InMemoryDatabase(), "instance-1");
  const gate = calls.gateOf(PROVIDER, RateLimitPolicy.of(policy));
  const breaker = calls.breakerOf(
    PROVIDER,
    CircuitBreakerPolicy.fixed({
      failureThreshold: 1,
      failureWindow: minutes(1),
      openDuration: seconds(10),
    }),
  );
  if (gate === undefined) throw new Error("no gate");
  return { clock, gate, breaker };
}

function shadow() {
  const onShed = vi.fn<NonNullable<ShadowRun["onShed"]>>();
  return { run: { experimentId: "exp-1", variantId: "v1", onShed } satisfies ShadowRun, onShed };
}

const SHED = expect.objectContaining({ code: "model.shadow-shed", provider: PROVIDER }) as Error;

/** Whether a shadow's call is let in now: what it holds is given back. */
async function letsIn(gate: ProviderGate): Promise<boolean> {
  try {
    const pass = await inShadowRun(shadow().run, () => gate.enter(live));
    await pass.release(0);
    return true;
  } catch (error) {
    expect(error).toEqual(SHED);
    return false;
  }
}

/** A carrier that ends every attempt as `attempt` says. */
const carrierOf = (attempt: Attempt<string>) => {
  const send = vi.fn(() => Promise.resolve(attempt));
  const drop = vi.fn(() => Promise.resolve());
  const carrier: AttemptCarrier<string> = { send, drop, hold: (answer) => answer };
  return { carrier, send, drop };
};

const optionsOf = ({ clock, gate, breaker }: ReturnType<typeof setUp>) => ({
  provider: PROVIDER,
  timeout: seconds(30),
  maxStreamDuration: minutes(5),
  retryPolicy: RetryPolicy.fixed({
    maxAttempts: 3,
    delay: seconds(1),
    retryOn: [ModelFailure.RateLimited, ModelFailure.ServerError],
  }),
  ...{ clock, gate, breaker },
});

const limited: Attempt<string> = {
  kind: "answered",
  answer: "429",
  failure: ModelFailure.RateLimited,
};

describe("#1665: a shadow call at the provider's rate limit", () => {
  it("is let in below 80 % of maxConcurrentCalls and shed from there, while a live call still fits", async () => {
    const { gate } = setUp({ maxConcurrentCalls: 5 });
    for (let held = 0; held < 3; held += 1) await gate.enter(live);
    expect(await letsIn(gate)).toBe(true);

    await gate.enter(live);

    expect(await letsIn(gate)).toBe(false);
    await expect(gate.enter(live)).resolves.toBeDefined();
  });

  it("is shed once less than 20 % of the minute's calls are left", async () => {
    const { gate } = setUp({ perMinute: { calls: 10 } });
    for (let made = 0; made < 8; made += 1) await gate.enter(live);
    // 20 % left is not less than 20 %: this one is let in, and counted
    expect(await letsIn(gate)).toBe(true);

    expect(await letsIn(gate)).toBe(false);
    await expect(gate.enter(live)).resolves.toBeDefined();
  });

  it("is shed once less than 20 % of the minute's tokens are left", async () => {
    const { gate } = setUp({ perMinute: { tokens: 100 } });
    const first = await gate.enter(live);
    await first.release(80);
    expect(await letsIn(gate)).toBe(true);
    const second = await gate.enter(live);
    await second.release(1);

    expect(await letsIn(gate)).toBe(false);
  });

  it("reads the thresholds the policy sets, including the allowed boundaries", async () => {
    const { gate } = setUp({
      maxConcurrentCalls: 4,
      shadowShedding: { atConcurrency: 0.5, belowHeadroom: 0 },
    });
    await gate.enter(live);
    expect(await letsIn(gate)).toBe(true);
    await gate.enter(live);

    expect(await letsIn(gate)).toBe(false);

    const atFull = setUp({
      maxConcurrentCalls: 2,
      shadowShedding: { atConcurrency: 1 },
    });
    await atFull.gate.enter(live);
    expect(await letsIn(atFull.gate)).toBe(true);
    await atFull.gate.enter(live);
    expect(await letsIn(atFull.gate)).toBe(false);
  });

  it("is shed while the provider's queue is paused after a live 429 or a live call waits", async () => {
    const paused = setUp({ maxConcurrentCalls: 10 });
    await paused.gate.slowDown(seconds(5));
    expect(await letsIn(paused.gate)).toBe(false);

    const busy = setUp({ maxConcurrentCalls: 1 });
    await busy.gate.enter(live);
    void busy.gate.enter(live);
    expect(await letsIn(busy.gate)).toBe(false);
  });

  it.each([
    [{ atConcurrency: 0 }, "atConcurrency"],
    [{ atConcurrency: 1.1 }, "atConcurrency"],
    [{ belowHeadroom: 1 }, "belowHeadroom"],
    [{ belowHeadroom: -0.1 }, "belowHeadroom"],
    [{ belowHeadroom: Number.NaN }, "belowHeadroom"],
  ])("refuses the threshold %j", (shadowShedding, name) => {
    expect(() => RateLimitPolicy.of({ maxConcurrentCalls: 1, shadowShedding })).toThrow(name);
  });
});

describe("#1665: a shadow call that meets a failing provider", () => {
  it("AC3: is sent once on a 429 and shed: no retry, no pause of the live queue, the breaker not told", async () => {
    const parts = setUp({ maxConcurrentCalls: 10 });
    const { carrier, send, drop } = carrierOf(limited);
    const { run, onShed } = shadow();

    const call = inShadowRun(run, () => runModelCall(optionsOf(parts), carrier, undefined));

    await expect(call).rejects.toEqual(SHED);
    expect(send).toHaveBeenCalledTimes(1);
    expect(drop).toHaveBeenCalledExactlyOnceWith("429");
    expect(onShed).toHaveBeenCalledExactlyOnceWith("rate_limit");
    expect(parts.gate.allowedNow()).toBe(10);
    expect(await letsIn(parts.gate)).toBe(true);
    expect(await parts.breaker.state()).toBe("closed");
  });

  it("sends nothing more once it was shed, and is counted once", async () => {
    const parts = setUp({ maxConcurrentCalls: 10 });
    const { run, onShed } = shadow();
    const first = carrierOf(limited);
    await expect(
      inShadowRun(run, () => runModelCall(optionsOf(parts), first.carrier, undefined)),
    ).rejects.toEqual(SHED);
    const next = carrierOf({ kind: "answered", answer: "ok" });

    await expect(
      inShadowRun(run, () => runModelCall(optionsOf(parts), next.carrier, undefined)),
    ).rejects.toEqual(SHED);

    expect(next.send).not.toHaveBeenCalled();
    expect(onShed).toHaveBeenCalledTimes(1);
  });

  it("takes no probe of a half-open breaker, and is shed while it is open", async () => {
    const parts = setUp({ maxConcurrentCalls: 10 });
    await parts.breaker.recordFailure();
    const { carrier, send } = carrierOf({ kind: "answered", answer: "ok" });
    for (const state of ["open", "half-open"]) {
      expect(await parts.breaker.state()).toBe(state);
      const { run, onShed } = shadow();
      await expect(
        inShadowRun(run, () => runModelCall(optionsOf(parts), carrier, undefined)),
      ).rejects.toEqual(SHED);
      expect(onShed).toHaveBeenCalledExactlyOnceWith("circuit_open");
      if (state === "open") await parts.clock.advance(seconds(11));
    }
    expect(send).not.toHaveBeenCalled();
    // the probe is still a live call's
    expect(await parts.breaker.admit()).toBe("probe");
  });

  it("a shadow's failure for good does not open the breaker", async () => {
    const parts = setUp({ maxConcurrentCalls: 10 });
    const { carrier } = carrierOf({ kind: "answered", answer: "401", refusal: "provider" });

    await inShadowRun(shadow().run, () => runModelCall(optionsOf(parts), carrier, undefined));

    expect(await parts.breaker.state()).toBe("closed");
  });

  it("a shadow's thrown 429 is shed without calling drop", async () => {
    const parts = setUp({ maxConcurrentCalls: 10 });
    const { carrier, drop } = carrierOf({
      kind: "threw",
      error: new Error("429"),
      failure: ModelFailure.RateLimited,
    });
    const { run, onShed } = shadow();

    await expect(
      inShadowRun(run, () => runModelCall(optionsOf(parts), carrier, undefined)),
    ).rejects.toEqual(SHED);

    expect(drop).not.toHaveBeenCalled();
    expect(onShed).toHaveBeenCalledExactlyOnceWith("rate_limit");
  });

  it("a shadow call is admitted as closed when the breaker is closed", async () => {
    const parts = setUp({ maxConcurrentCalls: 10 });

    const admission = await inShadowRun(shadow().run, () => parts.breaker.admit());

    expect(admission).toBe("closed");
  });

  it("a shadow's success does not close a half-open breaker", async () => {
    const parts = setUp({ maxConcurrentCalls: 10 });
    await parts.breaker.recordFailure();
    await parts.clock.advance(seconds(11));
    expect(await parts.breaker.state()).toBe("half-open");

    const transition = await inShadowRun(shadow().run, () => parts.breaker.recordSuccess());

    expect(transition).toBeUndefined();
    expect(await parts.breaker.state()).toBe("half-open");
  });
});
