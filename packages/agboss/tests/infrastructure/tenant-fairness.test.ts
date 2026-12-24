/**
 * #1616: the pure rules of the fair claim — what a claim charges a tenant, the order the three strategies give two rows, and the
 * cap and the exclusion that keep a row from being claimed. The stores' contract suites hold every store to the same numbers.
 */
import { describe, expect, it } from "vitest";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import {
  CLAIM_CHARGE,
  advancedTime,
  chargeOf,
  chargedState,
  fairlyFirst,
  keepsVirtualTime,
  mayClaimFairly,
  shareOf,
  virtualStartOf,
  type FairView,
  type QueueClaimFairness,
  type TenantQueueState,
} from "../../src/infrastructure/tenant-fairness.js";

const { TenantRoundRobin, TenantWeighted, TenantLeastInFlight, Fifo } = QueueBalancingStrategy;
const NOW = new Date(5000);
const state = (virtualTime: number, claimedTotal = 1): TenantQueueState => ({
  virtualTime,
  claimedTotal,
  updatedAt: new Date(0),
});

const viewOf = (
  fairness: QueueClaimFairness,
  states: Record<string, TenantQueueState> = {},
  active: Record<string, number> = {},
  systemTime = 0,
): FairView => ({
  fairness,
  startOf: (tenantId) => virtualStartOf(states[tenantId], systemTime),
  activeOf: (tenantId) => active[tenantId] ?? 0,
});

describe("what a claim charges", () => {
  it("a claim costs one million, whatever the weight, but for weighted claims: divided by it, rounded", () => {
    expect(CLAIM_CHARGE).toBe(1_000_000);
    for (const strategy of [TenantRoundRobin, TenantLeastInFlight])
      expect(chargeOf(strategy, 3)).toBe(1_000_000);
    expect(chargeOf(TenantWeighted, 1)).toBe(1_000_000);
    expect(chargeOf(TenantWeighted, 3)).toBe(333_333);
    expect(chargeOf(TenantWeighted, 6)).toBe(166_667);
    expect(chargeOf(TenantWeighted, 1000)).toBe(1000);
    expect(chargeOf(TenantWeighted, undefined)).toBe(1_000_000);
  });

  it("a weight out of its range, on a row an older build queued, is charged as the nearest one in it", () => {
    expect(chargeOf(TenantWeighted, 0)).toBe(1_000_000);
    expect(chargeOf(TenantWeighted, 5000)).toBe(1000);
  });

  it("a claim starts at the tenant's virtual time or the system's, the later", () => {
    expect(chargedState(undefined, 0, 1_000_000, NOW)).toEqual({
      virtualTime: 1_000_000,
      claimedTotal: 1,
      updatedAt: NOW,
    });
    expect(chargedState(state(9_000_000, 4), 5_000_000, 250_000, NOW)).toEqual({
      virtualTime: 9_250_000,
      claimedTotal: 5,
      updatedAt: NOW,
    });
    expect(chargedState(state(100), 5_000_000, 500_000, NOW)).toMatchObject({
      virtualTime: 5_500_000,
    });
  });

  it("the system's virtual time moves by one charge shared among those that wait, to the claim's start at least", () => {
    expect(advancedTime(0, 0, 1)).toBe(1_000_000);
    expect(advancedTime(500, 0, 4)).toBe(250_500);
    expect(advancedTime(500, 900_000, 4)).toBe(900_000);
    // to the nearest: a tenant of weight 1000 just charged 1000 stays ahead of one of weight 1 beside it
    expect(advancedTime(0, 0, 1001)).toBe(999);
    // never still, however many wait
    expect(advancedTime(7, 0, 10_000_000)).toBe(8);
  });

  it("a waiting tenant adds its weight to the sum for weighted claims, within the weights' range, and one for the others", () => {
    for (const strategy of [TenantRoundRobin, TenantLeastInFlight])
      expect(shareOf(strategy, 7)).toBe(1);
    expect(shareOf(TenantWeighted, 7)).toBe(7);
    expect(shareOf(TenantWeighted, undefined)).toBe(1);
    expect(shareOf(TenantWeighted, 0)).toBe(1);
    expect(shareOf(TenantWeighted, 5000)).toBe(1000);
  });

  it("an idle or an unknown tenant starts from the system's virtual time, never from the past", () => {
    expect(virtualStartOf(state(100), 5000)).toBe(5000);
    expect(virtualStartOf(state(7000), 5000)).toBe(7000);
    expect(virtualStartOf(undefined, 5000)).toBe(5000);
  });

  it("fifo and no fairness keep no virtual time", () => {
    expect(keepsVirtualTime(undefined)).toBe(false);
    expect(keepsVirtualTime({ strategy: Fifo })).toBe(false);
    for (const strategy of [TenantRoundRobin, TenantWeighted, TenantLeastInFlight])
      expect(keepsVirtualTime({ strategy })).toBe(true);
  });
});

describe("what may be claimed", () => {
  it("a row of a tenant under its cap and not excluded", () => {
    const view = viewOf(
      { strategy: Fifo, maxConcurrentPerTenant: 2, excludeTenantIds: ["x"] },
      {},
      { a: 1, b: 2 },
    );
    expect(mayClaimFairly(view, "a")).toBe(true);
    expect(mayClaimFairly(view, "b")).toBe(false);
    expect(mayClaimFairly(view, "x")).toBe(false);
    expect(mayClaimFairly(viewOf({ strategy: Fifo }, {}, { b: 99 }), "b")).toBe(true);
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

  it("the tenant with the least start, none before the system's virtual time", () => {
    const states = { a: state(12_000), b: state(11_000) };
    expect(firstOf(rows("a", "b"), viewOf({ strategy: TenantRoundRobin }, states))).toBe(1);
    // both behind the system's: they stand level, the order of the candidates decides
    const late = viewOf({ strategy: TenantRoundRobin }, states, {}, 20_000);
    expect(firstOf(rows("a", "b"), late)).toBe(0);
    expect(firstOf(rows("b", "a"), late)).toBe(0);
  });

  it("least-in-flight first by the rows at work, then by the start", () => {
    const states = { a: state(11_000), b: state(12_000) };
    expect(
      firstOf(rows("a", "b"), viewOf({ strategy: TenantLeastInFlight }, states, { a: 2, b: 1 })),
    ).toBe(1);
    expect(
      firstOf(rows("b", "a"), viewOf({ strategy: TenantLeastInFlight }, states, { a: 1, b: 1 })),
    ).toBe(1);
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

  it("two rows of one depth by where their tenants start at that depth", () => {
    const view: FairView = {
      ...viewOf({ strategy: TenantRoundRobin }),
      startOf: (tenantId, depth) => (tenantId === "a" ? depth : 3 - depth),
    };
    const at = (depth: number) => ["a", "b"].map((tenantId, index) => ({ tenantId, depth, index }));
    expect(fairlyFirst(at(1), (row) => row.depth, view)?.index).toBe(0);
    expect(fairlyFirst(at(2), (row) => row.depth, view)?.index).toBe(1);
  });

  it("skips a tenant at its cap or excluded, however deep its row, and answers nothing when every tenant is", () => {
    const capped = viewOf({ strategy: TenantRoundRobin, maxConcurrentPerTenant: 1 }, {}, { a: 1 });
    expect(firstOf(rows("a", "b"), capped)).toBe(1);
    expect(firstOf(rows("a"), capped)).toBeUndefined();
    expect(fairlyFirst([{ tenantId: "a", depth: 9 }], (row) => row.depth, capped)).toBeUndefined();
    const excluded = viewOf({ strategy: Fifo, excludeTenantIds: ["a", "b"] });
    expect(firstOf(rows("a", "b"), excluded)).toBeUndefined();
    expect(firstOf([], viewOf({ strategy: Fifo }))).toBeUndefined();
  });
});
