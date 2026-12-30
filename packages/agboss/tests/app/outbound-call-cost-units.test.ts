/**
 * #1843 — unit tests for `outbound-call-cost.ts`: price policies, scalar option validation,
 * cost metadata building, budget reservation, release, and booking (including uncharged results).
 */
import { describe, expect, it, vi } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import {
  assertValidSendOptions,
  bookCallCost,
  callCostOf,
  bookReplayedCost,
  nextCostOf,
  pricePolicyOf,
  priceRunFieldsOf,
  releaseCallCost,
  reserveCallCost,
  withPricePolicy,
} from "../../src/app/outbound-call-cost.js";
import type { CallRun } from "../../src/app/outbound-call-parts.js";
import type { CallAnswer } from "../../src/app/outbound-call-answer.js";
import type {
  OutboundCallCost,
  OutboundCallRecord,
} from "../../src/infrastructure/outbound-call-record.js";
import { BudgetScope, OutboundRecovery, Reconciliation, Ttl } from "../../src/index.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import { seconds, usd, type Usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { outboundFrame } from "../helpers/outbound-frame.js";

function makeRun(
  overrides: {
    readonly costPerCall?: Usd | undefined;
    readonly priceService?: string | undefined;
    readonly priceLedgerId?: ((idempotencyKey: string) => string) | undefined;
    readonly isUncharged?: ((result: unknown) => boolean) | undefined;
    readonly services?: Partial<CallRun<object, object>["frame"]["services"]>;
    readonly clock?: VirtualClock;
  } = {},
): CallRun<object, object> {
  const clock = overrides.clock ?? new VirtualClock();
  const base = testFrame();
  const frame = {
    ...base,
    execution: base.execution,
    step: base.step,
    services: { ...overrides.services },
  } as CallRun<object, object>["frame"];
  const key = effectKeyForTesting({
    scopeKey: "default:execution-1",
    tenantId: "default",
    leaseExecutionId: "execution-1",
    token: 1,
    idempotencyKey: "execution-1:pay:1",
    name: "charge",
  });
  const of = outboundFrame();
  return {
    parts: {
      repository: of.store,
      requiresMask: false,
      live: new Map(),
      owners: new Set(),
      log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
      clock,
    },
    key,
    options: {
      name: "charge",
      target: "stripe",
      operation: "charge",
      request: {},
      send: () => ({}),
      timeout: seconds(5),
      ttl: Ttl.Forever,
      maxPayloadSize: 65_536 as never,
      onUnknown: "hold",
      notSent: { trust: "lookup" } as never,
      isLookup: true,
      isDefiniteFailure: () => false,
      reconcile: () => Reconciliation.notExecuted(),
      costPerCall: overrides.costPerCall,
      priceService: overrides.priceService,
      priceLedgerId: overrides.priceLedgerId,
      isUncharged: overrides.isUncharged,
    },
    frame,
    idempotencyKey: "wire-key-1",
    answer: { isAnswered: false } satisfies CallAnswer,
  };
}

describe("#1843: pricePolicy attachment and priceRunFieldsOf", () => {
  it("attaches and reads back a PricePolicy without mutating public shape", () => {
    const options = { target: "peer" };
    expect(pricePolicyOf(options)).toBeUndefined();

    const isUncharged = (r: unknown) => r === "refused";
    const ledgerId = (k: string) => `a2a:${k}:price`;
    const attached = withPricePolicy(options, {
      ledgerId,
      service: "a2a:peer",
      isUncharged,
    });
    expect(attached).toBe(options);
    expect(pricePolicyOf(options)).toEqual({ ledgerId, service: "a2a:peer", isUncharged });

    expect(priceRunFieldsOf(options, usd(0.25))).toEqual({
      costPerCall: 0.25,
      priceLedgerId: ledgerId,
      priceService: "a2a:peer",
      isUncharged,
    });
  });

  it("omits costPerCall and policy fields when absent", () => {
    const plain = {};
    const fields = priceRunFieldsOf(plain, undefined);
    expect(fields).toEqual({});
    expect(Object.keys(fields)).toEqual([]);

    const withPriceOnly = priceRunFieldsOf(plain, usd(1));
    expect(withPriceOnly).toEqual({ costPerCall: 1 });
    expect(Object.keys(withPriceOnly)).toEqual(["costPerCall"]);
  });
});

describe("#1843: assertValidSendOptions", () => {
  const baseOptions = {
    name: "charge",
    target: "stripe",
    operation: "charge",
    request: {},
    send: () => ({}),
    timeout: seconds(5),
    ttl: Ttl.Forever as Ttl.Forever,
    recovery: OutboundRecovery.permanentLookup<object>(() => Reconciliation.notExecuted()),
  };

  it.each([-0.5, Number.NaN, Number.POSITIVE_INFINITY, "1" as never])(
    "refuses invalid costPerCall (%s) with ConfigError.Option",
    (bad) => {
      let thrown: unknown;
      try {
        assertValidSendOptions(
          { ...baseOptions, costPerCall: bad as Usd },
          undefined,
          Ttl.Forever,
          baseOptions.send,
          baseOptions.target,
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ConfigError.Option);
      expect((thrown as Error).message).toBe(
        "Idempotency.sendOnce: costPerCall is not a finite number of dollars from 0 — nothing was recorded, run or sent",
      );
    },
  );

  it("accepts undefined, zero, and positive finite costPerCall", () => {
    for (const valid of [undefined, usd(0), usd(1.5)]) {
      expect(() => {
        assertValidSendOptions(
          { ...baseOptions, costPerCall: valid },
          undefined,
          Ttl.Forever,
          baseOptions.send,
          baseOptions.target,
        );
      }).not.toThrow();
    }
  });
});

describe("#1843: callCostOf, reserveCallCost, releaseCallCost, bookCallCost", () => {
  const sampleCounter = {
    budget: "tenant-daily",
    scope: BudgetScope.Tenant,
    key: "default",
    period: "2026-01-05",
  };

  const COST: OutboundCallCost = {
    usd: 0.5,
    ledgerId: "outbound:wire-key-1:price",
    service: "outbound:stripe",
    counters: [sampleCounter],
  };

  it("returns undefined for undefined, non-finite, zero, or negative prices", () => {
    for (const price of [undefined, Number.NaN as Usd, 0 as Usd, -1 as Usd]) {
      expect(callCostOf(makeRun({ costPerCall: price }))).toBeUndefined();
    }
  });

  it("builds default service, ledgerId, and empty counters when hooks are absent or return undefined", () => {
    const run = makeRun({ costPerCall: usd(0.5) });
    const cost = callCostOf(run);
    expect(cost).toEqual({
      usd: 0.5,
      ledgerId: expect.stringMatching(/^outbound:wire-key-1:[0-9a-f-]{36}:price$/),
      service: "outbound:stripe",
      counters: [],
    });
    // the next record under the key is another payment
    expect(callCostOf(run)?.ledgerId).not.toBe(cost?.ledgerId);

    const runWithUndefinedCounters = makeRun({
      costPerCall: usd(0.5),
      services: { countersNow: () => undefined as never },
    });
    expect(callCostOf(runWithUndefinedCounters)?.counters).toEqual([]);
  });

  it("uses custom priceService, priceLedgerId, and countersNow", () => {
    const clock = new VirtualClock();
    const countersNow = vi.fn(() => [sampleCounter]);
    const run = makeRun({
      costPerCall: usd(0.75),
      priceService: "a2a:billing",
      priceLedgerId: (k) => `custom:${k}`,
      services: { countersNow },
      clock,
    });
    expect(callCostOf(run)).toEqual({
      usd: 0.75,
      ledgerId: "custom:wire-key-1",
      service: "a2a:billing",
      counters: [sampleCounter],
    });
    expect(countersNow).toHaveBeenCalledWith(clock.now());
  });

  it("reserves and releases safely with or without service hooks", () => {
    const cost: OutboundCallCost = {
      usd: 0.5,
      ledgerId: "outbound:wire-key-1:price",
      service: "outbound:stripe",
      counters: [sampleCounter],
    };
    expect(() => {
      reserveCallCost(makeRun(), cost);
      releaseCallCost(makeRun());
    }).not.toThrow();

    const reserveBudget = vi.fn();
    const releaseBudgetReservation = vi.fn();
    const run = makeRun({ services: { reserveBudget, releaseBudgetReservation } });
    reserveCallCost(run, undefined);
    expect(reserveBudget).not.toHaveBeenCalled();

    reserveCallCost(run, cost);
    expect(reserveBudget).toHaveBeenCalledWith("wire-key-1", 0.5, [sampleCounter]);

    releaseCallCost(run);
    expect(releaseBudgetReservation).toHaveBeenCalledWith("wire-key-1");
  });

  it("bookCallCost skips undefined cost, releases uncharged calls without reporting, and books charged calls once then releases", () => {
    const madeAt = new Date("2026-01-05T10:00:00.000Z");
    const cost: OutboundCallCost = {
      usd: 0.6,
      ledgerId: "outbound:wire-key-1:price",
      service: "outbound:stripe",
      counters: [sampleCounter],
    };

    const reportUsage = vi.fn();
    const releaseBudgetReservation = vi.fn();
    const run = makeRun({
      isUncharged: (result) => (result as { refused?: boolean }).refused === true,
      services: { reportUsage, releaseBudgetReservation },
    });

    bookCallCost(run, undefined, { refused: false }, madeAt);
    expect(reportUsage).not.toHaveBeenCalled();
    expect(releaseBudgetReservation).not.toHaveBeenCalled();

    bookCallCost(run, cost, { refused: true }, madeAt);
    expect(reportUsage).not.toHaveBeenCalled();
    expect(releaseBudgetReservation).toHaveBeenCalledTimes(1);
    expect(releaseBudgetReservation).toHaveBeenCalledWith("wire-key-1");

    bookCallCost(run, cost, { refused: false }, madeAt);
    expect(reportUsage).toHaveBeenCalledTimes(1);
    expect(reportUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        ledgerKey: { id: "outbound:wire-key-1:price", madeAt },
        costUsd: 0.6,
        model: "outbound:stripe",
        caller: "service:outbound:stripe",
      }),
    );
    expect(releaseBudgetReservation).toHaveBeenCalledTimes(2);

    // missing reportUsage still releases
    const releaseOnly = vi.fn();
    bookCallCost(
      makeRun({ services: { releaseBudgetReservation: releaseOnly } }),
      cost,
      {},
      madeAt,
    );
    expect(releaseOnly).toHaveBeenCalledWith("wire-key-1");
  });

  it("bookCallCost gives the reservation back before it reports: never both at once", () => {
    const order: string[] = [];
    const run = makeRun({
      services: {
        reportUsage: () => order.push("reported"),
        releaseBudgetReservation: () => order.push("released"),
      },
    });

    bookCallCost(run, COST, {}, new Date(0));

    expect(order).toEqual(["released", "reported"]);
  });

  it("bookReplayedCost leaves the reservation to bookOnce, and reports what it gives back", async () => {
    const kept = { caller: "kept" };
    const bookOnce = vi.fn(() => Promise.resolve(kept));
    const reportUsage = vi.fn();
    const releaseBudgetReservation = vi.fn();
    const run = makeRun({
      services: { bookOnce, reportUsage, releaseBudgetReservation } as never,
    });

    await bookReplayedCost(run, COST, {}, new Date(0));

    expect(bookOnce).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ledgerKey: { id: COST.ledgerId, madeAt: new Date(0) } }),
      COST.counters,
      "wire-key-1",
    );
    expect(reportUsage).toHaveBeenCalledExactlyOnceWith(kept);
    expect(releaseBudgetReservation).not.toHaveBeenCalled();
  });

  it("bookReplayedCost of a call that is not charged books nothing and gives the reservation back; of a charged one it books", async () => {
    const bookOnce = vi.fn(() => Promise.resolve({ caller: "kept" }));
    const reportUsage = vi.fn();
    const releaseBudgetReservation = vi.fn();
    const run = makeRun({
      isUncharged: (result) => result === "refused",
      services: { bookOnce, reportUsage, releaseBudgetReservation } as never,
    });

    await bookReplayedCost(run, COST, "refused", new Date(0));
    expect(bookOnce).not.toHaveBeenCalled();
    expect(reportUsage).not.toHaveBeenCalled();
    expect(releaseBudgetReservation).toHaveBeenCalledExactlyOnceWith("wire-key-1");

    await bookReplayedCost(run, COST, "charged", new Date(0));
    expect(bookOnce).toHaveBeenCalledOnce();
    expect(releaseBudgetReservation).toHaveBeenCalledOnce();
  });

  it("bookReplayedCost books the price of a frame that takes no reports too", async () => {
    const bookOnce = vi.fn(() => Promise.resolve({ caller: "kept" }));

    await bookReplayedCost(
      makeRun({ services: { bookOnce } as never }),
      COST,
      "charged",
      new Date(0),
    );

    expect(bookOnce).toHaveBeenCalledOnce();
  });

  it("nextCostOf: the price now under the record's ledger id; none declared, the old one only while it may be owed", () => {
    const priced = makeRun({ costPerCall: usd(0.75) });
    const free = makeRun({});
    const found = { cost: COST } as OutboundCallRecord;
    const unpriced = {} as OutboundCallRecord;

    expect(nextCostOf(priced, found, false)).toMatchObject({
      cost: { usd: 0.75, ledgerId: COST.ledgerId },
    });
    expect(nextCostOf(priced, unpriced, false).cost?.ledgerId).toMatch(/^outbound:wire-key-1:/);
    expect(nextCostOf(free, found, true)).toEqual({ cost: COST });
    expect(nextCostOf(free, found, false)).toEqual({ cost: null });
    expect(nextCostOf(free, unpriced, false)).toEqual({});
  });
});
