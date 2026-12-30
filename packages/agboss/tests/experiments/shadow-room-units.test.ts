/** #1665 (Q6): what room a shadow's call asks for, what it gives back when it gets none, and what it says of a shed run. */
import { describe, expect, it, vi } from "vitest";
import { inShadowRun, outcomeOf, type ShadowRun } from "../../src/experiments/shadow-run.js";
import {
  shadowCallOf,
  shadowPassOf,
  shedOf,
  type ShadowRoom,
} from "../../src/models/calls/shadow-shed.js";
import { RateLimitPolicy } from "../../src/models/index.js";
import { minutes } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const PROVIDER = "busy-provider";
const NEAR_LIMIT =
  "busy-provider is left to live traffic: the provider is close to its limit; the shadow run is dropped";
const LEASE = { key: "slots", slotId: "1" };

const runOf = (more: Partial<ShadowRun> = {}): ShadowRun => ({
  experimentId: "e",
  variantId: "v",
  ...more,
});

interface Room {
  readonly limits: Parameters<typeof RateLimitPolicy.of>[0];
  readonly room?: Partial<ShadowRoom>;
  readonly usedTokens?: number;
  readonly calls?: number | undefined;
  readonly lease?: object | undefined;
}

function rig({ limits, room = {}, usedTokens = 0, ...rest }: Room) {
  const { calls, lease } = { calls: 1, lease: LEASE, ...rest };
  const addToWindow = vi.fn((key: string) =>
    Promise.resolve(key === "tokens" ? usedTokens : calls),
  );
  const acquire = vi.fn(() => Promise.resolve(lease));
  const release = vi.fn(() => Promise.resolve());
  const onShed = vi.fn();
  const run = runOf({ onShed });
  const held = vi.fn(() => ({ release: () => Promise.resolve() }));
  const full = asFixture<ShadowRoom>({
    rateLimits: { addToWindow, acquire, release, pausedUntil: () => Promise.resolve(undefined) },
    policy: RateLimitPolicy.of(limits),
    keys: { slots: "slots", calls: "calls", tokens: "tokens", cooldown: "cooldown" },
    ...{ isFull: false, inFlight: 0, allowed: 10, ...room },
  });
  const entered = () => shadowPassOf(run, PROVIDER, full, held);
  const shed = async () => {
    await expect(entered()).rejects.toMatchObject({
      code: "model.shadow-shed",
      provider: PROVIDER,
      message: expect.stringContaining(NEAR_LIMIT) as unknown,
    });
    expect(onShed.mock.calls).toEqual([["rate_limit"]]);
    expect(outcomeOf(run)).toBe("rate_limit");
    expect(held).not.toHaveBeenCalled();
  };
  return { addToWindow, acquire, release, held, entered, shed };
}

describe("a shadow's call is let in", () => {
  it("with one slot of those a shadow may take, and counted while the live calls keep their part", async () => {
    const limits = { maxConcurrentCalls: 10, perMinute: { calls: 100, tokens: 1000 } };
    const one = rig({ limits, room: { inFlight: 7 }, usedTokens: 800 });
    await one.entered();
    expect(one.acquire).toHaveBeenCalledExactlyOnceWith("slots", 8, minutes(1));
    expect(one.addToWindow.mock.calls).toEqual([
      ["tokens", 0, minutes(1)],
      ["calls", 1, minutes(1), 81],
    ]);
    expect(one.held).toHaveBeenCalledExactlyOnceWith(LEASE);
    expect(one.release).not.toHaveBeenCalled();
  });

  it("asking for nothing the provider does not limit", async () => {
    const tokens = rig({ limits: { perMinute: { tokens: 1000 } } });
    await tokens.entered();
    expect(tokens.addToWindow.mock.calls).toEqual([["tokens", 0, minutes(1)]]);
    expect(tokens.acquire).not.toHaveBeenCalled();
    expect(tokens.held).toHaveBeenCalledExactlyOnceWith(undefined);

    const slots = rig({ limits: { maxConcurrentCalls: 10 } });
    await slots.entered();
    expect(slots.addToWindow).not.toHaveBeenCalled();
  });
});

describe("a shadow's call is shed", () => {
  const limits = { maxConcurrentCalls: 10, perMinute: { calls: 100, tokens: 1000 } };

  it.each([
    ["a live call waits", { room: { isFull: true } }],
    ["the instance has as many in flight as a shadow may find", { room: { inFlight: 8 } }],
    ["the minute's tokens are near their limit", { usedTokens: 801 }],
  ])("before a slot is asked for when %s", async (_why, more) => {
    const one = rig({ limits, ...more });
    await one.shed();
    expect(one.acquire).not.toHaveBeenCalled();
  });

  it("when no slot is free, with nothing counted", async () => {
    const one = rig({ limits, lease: undefined });
    await one.shed();
    expect(one.addToWindow).toHaveBeenCalledOnce();
    expect(one.release).not.toHaveBeenCalled();
  });

  it("when the minute has no call to spare, its slot given back if it took one", async () => {
    const one = rig({ limits, calls: undefined });
    await one.shed();
    expect(one.release).toHaveBeenCalledExactlyOnceWith(LEASE);

    const none = rig({ limits: { perMinute: { calls: 100 } }, calls: undefined });
    await none.shed();
    expect(none.release).not.toHaveBeenCalled();
  });
});

describe("a shed run", () => {
  it("says why its first call was shed, once, and makes no other", () => {
    const onShed = vi.fn();
    const run = runOf({ onShed });
    expect(shadowCallOf(PROVIDER)).toBeUndefined();
    expect(inShadowRun(run, () => shadowCallOf(PROVIDER))).toBe(run);

    const text =
      "busy-provider is left to live traffic: the provider's breaker is not closed; the shadow run is dropped";
    expect(shedOf(run, PROVIDER, "circuit_open").message).toContain(text);
    expect(() => inShadowRun(run, () => shadowCallOf(PROVIDER))).toThrow(text);
    expect(onShed.mock.calls).toEqual([["circuit_open"]]);
  });

  it("needs nobody to tell", () => {
    expect(shedOf(runOf(), PROVIDER, "rate_limit").message).toContain(NEAR_LIMIT);
  });
});
