/**
 * #1616: the pure rules of the fair claim — what a claim charges a tenant, the order the three strategies give two rows, and the
 * cap and the exclusion that keep a row from being claimed. The stores' contract suites hold every store to the same numbers.
 */
import { describe, expect, it } from "vitest";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import {
  VIRTUAL_TIME_STEP,
  chargedState,
  chargedWeightOf,
  fairlyFirst,
  keepsVirtualTime,
  mayClaimFairly,
  virtualStartOf,
  type FairView,
  type QueueClaimFairness,
  type TenantQueueState,
} from "../../src/infrastructure/tenant-fairness.js";

const { TenantRoundRobin, TenantWeighted, TenantLeastInFlight, Fifo } = QueueBalancingStrategy;
const state = (virtualTime: number, claimedTotal = 1): TenantQueueState => ({
  virtualTime,
  claimedTotal,
  updatedAt: new Date(0),
});

const viewOf = (
  fairness: QueueClaimFairness,
  states: Record<string, TenantQueueState> = {},
  running: Record<string, number> = {},
  now = 10_000,
): FairView => ({
  fairness,
  now,
  stateOf: (tenantId) => states[tenantId],
  runningOf: (tenantId) => running[tenantId] ?? 0,
});

describe("what a claim charges", () => {
  it("one step is 1000 virtual milliseconds, divided by the weight", () => {
    expect(VIRTUAL_TIME_STEP).toBe(1000);
    expect(chargedState(undefined, new Date(5000), 1)).toEqual({
      virtualTime: 6000,
      claimedTotal: 1,
      updatedAt: new Date(5000),
    });
    expect(chargedState(state(9000, 4), new Date(5000), 4)).toEqual({
      virtualTime: 9250,
      claimedTotal: 5,
      updatedAt: new Date(5000),
    });
  });

  it("an idle tenant starts from the clock, never from the past", () => {
    expect(chargedState(state(100), new Date(5000), 2).virtualTime).toBe(5500);
    expect(virtualStartOf(state(100), 5000)).toBe(5000);
    expect(virtualStartOf(state(7000), 5000)).toBe(7000);
    expect(virtualStartOf(undefined, 5000)).toBe(5000);
  });

  it("only weighted claims read the row's weight, from 1", () => {
    expect(chargedWeightOf(TenantWeighted, 3)).toBe(3);
    expect(chargedWeightOf(TenantWeighted, 0)).toBe(1);
    expect(chargedWeightOf(TenantWeighted, undefined)).toBe(1);
    expect(chargedWeightOf(TenantRoundRobin, 3)).toBe(1);
    expect(chargedWeightOf(TenantLeastInFlight, 3)).toBe(1);
  });

  it("fifo and no fairness keep no virtual time", () => {
    expect(keepsVirtualTime(undefined)).toBe(false);
    expect(keepsVirtualTime({ strategy: Fifo })).toBe(false);
    for (const strategy of [TenantRoundRobin, TenantWeighted, TenantLeastInFlight])
      expect(keepsVirtualTime({ strategy })).toBe(true);
  });
});

describe("what may be claimed", () => {
  it("a tenant under its cap and not excluded", () => {
    const view = viewOf(
      { strategy: Fifo, maxConcurrentPerTenant: 2, excludeTenantIds: ["x"] },
      {},
      { a: 1, b: 2 },
    );
    expect(mayClaimFairly(view, "a", 1)).toBe(true);
    expect(mayClaimFairly(view, "b", 1)).toBe(false);
    expect(mayClaimFairly(view, "x", 1)).toBe(false);
    expect(mayClaimFairly(viewOf({ strategy: Fifo }, {}, { b: 99 }), "b", 1)).toBe(true);
  });
});

const rows = (...tenants: string[]) =>
  tenants.map((tenantId, index) => ({ tenantId, depth: 1, index }));
const firstOf = (candidates: ReturnType<typeof rows>, view: FairView) =>
  fairlyFirst(candidates, (row) => row.depth, view)?.index;

describe("which row goes first", () => {
  it("the order of the candidates when the strategy is fifo, or when the tenants stand level", () => {
    expect(firstOf(rows("a", "b"), viewOf({ strategy: Fifo }, { a: state(99_000) }))).toBe(0);
    expect(firstOf(rows("a", "b"), viewOf({ strategy: TenantRoundRobin }))).toBe(0);
  });

  it("the tenant with the least virtual time, none before the clock", () => {
    const view = viewOf({ strategy: TenantRoundRobin }, { a: state(12_000), b: state(11_000) });
    expect(firstOf(rows("a", "b"), view)).toBe(1);
    // a stale time is the clock: both stand level, the order of the candidates decides
    const stale = viewOf({ strategy: TenantRoundRobin }, { a: state(100), b: state(5000) });
    expect(firstOf(rows("a", "b"), stale)).toBe(0);
    expect(firstOf(rows("b", "a"), stale)).toBe(0);
  });

  it("least-in-flight first by running rows, then by virtual time", () => {
    const states = { a: state(11_000), b: state(12_000) };
    expect(
      firstOf(rows("a", "b"), viewOf({ strategy: TenantLeastInFlight }, states, { a: 2, b: 1 })),
    ).toBe(1);
    expect(
      firstOf(rows("a", "b"), viewOf({ strategy: TenantLeastInFlight }, states, { a: 1, b: 1 })),
    ).toBe(0);
    expect(
      firstOf(rows("a", "b"), viewOf({ strategy: TenantRoundRobin }, states, { a: 2, b: 1 })),
    ).toBe(0);
  });

  it("the deepest row first, whatever its tenant's time", () => {
    const view = viewOf({ strategy: TenantRoundRobin }, { a: state(50_000) });
    const candidates = [
      { tenantId: "b", depth: 1, index: 0 },
      { tenantId: "a", depth: 3, index: 1 },
      { tenantId: "b", depth: 2, index: 2 },
    ];
    expect(fairlyFirst(candidates, (row) => row.depth, view)?.index).toBe(1);
  });

  it("the cap holds a root back and never a child of depth 2 or more, which still counts", () => {
    const capped = viewOf({ strategy: Fifo, maxConcurrentPerTenant: 1 }, {}, { a: 1 });
    expect(mayClaimFairly(capped, "a", 1)).toBe(false);
    expect(mayClaimFairly(capped, "a", 2)).toBe(true);
    expect(mayClaimFairly(capped, "a", 5)).toBe(true);
  });

  it("skips a tenant at its cap or excluded, and answers nothing when every tenant is", () => {
    const capped = viewOf({ strategy: TenantRoundRobin, maxConcurrentPerTenant: 1 }, {}, { a: 1 });
    expect(firstOf(rows("a", "b"), capped)).toBe(1);
    expect(firstOf(rows("a"), capped)).toBeUndefined();
    const excluded = viewOf({ strategy: Fifo, excludeTenantIds: ["a", "b"] });
    expect(firstOf(rows("a", "b"), excluded)).toBeUndefined();
    expect(firstOf([], viewOf({ strategy: Fifo }))).toBeUndefined();
  });
});
