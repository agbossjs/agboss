import { describe, expect, it, vi } from "vitest";
import { BudgetPeriod, BudgetScope } from "../../src/budgets/budget.js";
import {
  reservationCounterKey,
  reservedByCounterOf,
  reservedUsdFor,
  storedReservationsOf,
  type OutboundReservationStore,
  type ReservedCall,
} from "../../src/budgets/budget-reservations.js";
import { ReservationHold } from "../../src/budgets/reservation-hold.js";
import {
  BudgetMeter,
  counterOf,
  type ExecutionBudgetRecord,
} from "../../src/budgets/execution-budgets.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import {
  counterKeyOf,
  InMemoryCostLedgerRepository,
  type CostCounter,
} from "../../src/infrastructure/cost-ledger.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../../src/infrastructure/outbound-call.repository.js";
import { serviceUsageOf } from "../../src/components/spend-recorder.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { usd } from "../../src/units/index.js";
import { VirtualClock } from "../../src/testing/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const NOW = new Date("2026-10-20T12:00:00.000Z");

const counter = (
  budget: string,
  scope: BudgetScope,
  key: string,
  period = "2026-10-20",
): CostCounter => ({ budget, scope, key, period });

const tenantCounter = counter("tenant-daily", BudgetScope.Tenant, "t-1");
const appCounter = counter("app-daily", BudgetScope.Application, "my-app");
const execCounter = counter("exec-budget", BudgetScope.Execution, "root-1");

const tenantKey = counterKeyOf(tenantCounter);
const appKey = counterKeyOf(appCounter);
const execKey = counterKeyOf(execCounter);

const budgetRecord = (
  scope: BudgetScope,
  key: string,
  maxSpend?: number,
  maxTokens?: number,
): ExecutionBudgetRecord => ({
  budget: { name: `${scope}-daily` },
  scope,
  period: BudgetPeriod.Day,
  key,
  ...(maxSpend === undefined ? {} : { maxSpend }),
  ...(maxTokens === undefined ? {} : { maxTokens }),
});

const callRecord = (
  idempotencyKey: string,
  usd: number | undefined,
  counters: readonly CostCounter[] = [tenantCounter],
  status: OutboundCallStatus = OutboundCallStatus.Pending,
): OutboundCallRecord =>
  asFixture<OutboundCallRecord>({
    name: "charge",
    operation: "charge",
    target: "stripe",
    idempotencyKey,
    executionId: "root-1",
    rootExecutionId: "root-1",
    tenantId: "t-1",
    status,
    attemptStartedAt: NOW.toISOString(),
    ...(usd === undefined
      ? {}
      : {
          cost: {
            usd,
            ledgerId: `outbound:${idempotencyKey}:price`,
            service: "outbound:stripe",
            counters,
          },
        }),
  });

const emptyStore = (): OutboundReservationStore => ({
  findAllByTenantIdAndStatus: vi.fn().mockResolvedValue({ items: [] }),
  findAllByTenantIdAndRootExecutionId: vi.fn().mockResolvedValue([]),
  findAllPendingByCounters: vi.fn().mockResolvedValue([]),
});

describe("storedReservationsOf", () => {
  it("returns empty without store, records, or tenantId", async () => {
    const store = emptyStore();
    expect(
      (
        await storedReservationsOf(
          undefined,
          [budgetRecord(BudgetScope.Tenant, "t-1", 10)],
          undefined,
          NOW,
        )
      ).size,
    ).toBe(0);
    expect((await storedReservationsOf(store, [], "t-1", NOW)).size).toBe(0);
    expect(
      (
        await storedReservationsOf(
          store,
          [budgetRecord(BudgetScope.Application, "my-app", 10)],
          undefined,
          NOW,
        )
      ).size,
    ).toBe(0);
    expect(store.findAllByTenantIdAndStatus).not.toHaveBeenCalled();
    expect(store.findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();
    expect(store.findAllPendingByCounters).not.toHaveBeenCalled();
  });

  it("derives tenantId from a Tenant budget record when knownTenantId is omitted", async () => {
    const findAllByTenantIdAndStatus = vi.fn().mockResolvedValue({
      items: [{ ...callRecord("k-1", 2.5), tenantId: "t-from-record" }],
    });
    const store: OutboundReservationStore = {
      findAllByTenantIdAndStatus,
      findAllByTenantIdAndRootExecutionId: vi.fn(),
      findAllPendingByCounters: vi.fn().mockResolvedValue([]),
    };
    const reserved = await storedReservationsOf(
      store,
      [
        budgetRecord(BudgetScope.Execution, "root-1", 10),
        budgetRecord(BudgetScope.Tenant, "t-from-record", 10),
      ],
      undefined,
      NOW,
    );
    expect(findAllByTenantIdAndStatus).toHaveBeenCalledWith({
      tenantId: "t-from-record",
      status: OutboundCallStatus.Pending,
      limit: expect.any(Number),
    });
    expect(reserved.get("k-1")?.usd).toBe(2.5);
  });

  it("pages tenant pending calls until nextCursor is absent or a page is empty", async () => {
    const findAllByTenantIdAndStatus = vi
      .fn()
      .mockResolvedValueOnce({
        items: [callRecord("k-1", 1)],
        nextCursor: "c-1",
      })
      .mockResolvedValueOnce({
        items: [callRecord("k-2", 2)],
        nextCursor: "c-2",
      })
      .mockResolvedValueOnce({
        items: [],
        nextCursor: "c-3",
      });
    const store: OutboundReservationStore = {
      findAllByTenantIdAndStatus,
      findAllByTenantIdAndRootExecutionId: vi.fn(),
      findAllPendingByCounters: vi.fn().mockResolvedValue([]),
    };
    const reserved = await storedReservationsOf(
      store,
      [budgetRecord(BudgetScope.Tenant, "t-1", 10)],
      "t-1",
      NOW,
    );
    expect(findAllByTenantIdAndStatus).toHaveBeenCalledTimes(3);
    expect(findAllByTenantIdAndStatus.mock.calls[0]?.[0]).not.toHaveProperty("cursor");
    expect(findAllByTenantIdAndStatus.mock.calls[1]?.[0]).toHaveProperty("cursor", "c-1");
    expect(findAllByTenantIdAndStatus.mock.calls[2]?.[0]).toHaveProperty("cursor", "c-2");
    expect([...reserved.keys()]).toEqual(["k-1", "k-2"]);
  });

  it("reads findAllPendingByCounters without a tenant scan for an Application dollar cap", async () => {
    const findAllByTenantIdAndStatus = vi.fn();
    const findAllPendingByCounters = vi.fn().mockResolvedValue([
      {
        tenantId: "t-1",
        idempotencyKey: "k-app",
        cost: {
          usd: 3,
          ledgerId: "outbound:k-app:price",
          service: "outbound:stripe",
          counters: [appCounter],
        },
      },
      {
        tenantId: "t-2",
        idempotencyKey: "k-app",
        cost: {
          usd: 4,
          ledgerId: "outbound:k-app-2:price",
          service: "outbound:stripe",
          counters: [appCounter],
        },
      },
    ]);
    const store: OutboundReservationStore = {
      findAllByTenantIdAndStatus,
      findAllByTenantIdAndRootExecutionId: vi.fn(),
      findAllPendingByCounters,
    };
    const reserved = await storedReservationsOf(
      store,
      [
        budgetRecord(BudgetScope.Tenant, "t-1", undefined, 1000),
        budgetRecord(BudgetScope.Application, "my-app", 10),
      ],
      "t-1",
      NOW,
    );
    expect(findAllByTenantIdAndStatus).not.toHaveBeenCalled();
    expect(findAllPendingByCounters).toHaveBeenCalledWith([
      { ...appCounter, budget: "application-daily" },
    ]);
    expect(reserved.get("k-app")?.usd).toBe(3);
    expect(reservedByCounterOf(reserved).get(appKey)).toBe(7);
  });

  it("deduplicates current tenant calls between tenant scan and findAllPendingByCounters while keeping other tenants", async () => {
    const findAllByTenantIdAndStatus = vi.fn().mockResolvedValue({
      items: [callRecord("shared", 3, [tenantCounter, appCounter])],
    });
    const findAllPendingByCounters = vi.fn().mockResolvedValue([
      {
        tenantId: "t-1",
        idempotencyKey: "shared",
        cost: {
          usd: 3,
          ledgerId: "outbound:shared:price",
          service: "outbound:stripe",
          counters: [tenantCounter, appCounter],
        },
      },
      {
        tenantId: "t-other",
        idempotencyKey: "shared",
        cost: {
          usd: 5,
          ledgerId: "outbound:shared-other:price",
          service: "outbound:stripe",
          counters: [appCounter],
        },
      },
      {
        tenantId: "t-other",
        idempotencyKey: "other-2",
        cost: {
          usd: 2,
          ledgerId: "outbound:other-2:price",
          service: "outbound:stripe",
          counters: [appCounter],
        },
      },
      {
        tenantId: "t-third",
        idempotencyKey: "shared",
        cost: {
          usd: 6,
          ledgerId: "outbound:shared-third:price",
          service: "outbound:stripe",
          counters: [appCounter],
        },
      },
    ]);
    const store: OutboundReservationStore = {
      findAllByTenantIdAndStatus,
      findAllByTenantIdAndRootExecutionId: vi.fn(),
      findAllPendingByCounters,
    };
    const reserved = await storedReservationsOf(
      store,
      [
        budgetRecord(BudgetScope.Tenant, "t-1", 10),
        budgetRecord(BudgetScope.Application, "my-app", 20),
      ],
      "t-1",
      NOW,
    );
    expect(findAllByTenantIdAndStatus).toHaveBeenCalledTimes(1);
    expect(findAllPendingByCounters).toHaveBeenCalledWith([
      { ...appCounter, budget: "application-daily" },
    ]);
    expect(reserved.size).toBe(4);
    expect(reservedByCounterOf(reserved).get(tenantKey)).toBe(3);
    expect(reservedByCounterOf(reserved).get(appKey)).toBe(16);
  });

  it("scans only the execution root when only an Execution dollar cap is set", async () => {
    const findAllByTenantIdAndStatus = vi.fn();
    const findAllPendingByCounters = vi.fn();
    const findAllByTenantIdAndRootExecutionId = vi
      .fn()
      .mockResolvedValue([callRecord("k-exec", 4, [execCounter])]);
    const store: OutboundReservationStore = {
      findAllByTenantIdAndStatus,
      findAllByTenantIdAndRootExecutionId,
      findAllPendingByCounters,
    };
    const reserved = await storedReservationsOf(
      store,
      [
        budgetRecord(BudgetScope.Application, "my-app", undefined, 1000),
        budgetRecord(BudgetScope.Execution, "root-1", 10),
      ],
      "t-1",
      NOW,
    );
    expect(findAllByTenantIdAndStatus).not.toHaveBeenCalled();
    expect(findAllPendingByCounters).not.toHaveBeenCalled();
    expect(findAllByTenantIdAndRootExecutionId).toHaveBeenCalledWith("t-1", "root-1");
    expect(reserved.get("k-exec")?.usd).toBe(4);
  });

  it("skips all store reads for token-only budgets", async () => {
    const store = emptyStore();
    const reserved = await storedReservationsOf(
      store,
      [
        budgetRecord(BudgetScope.Tenant, "t-1", undefined, 1000),
        budgetRecord(BudgetScope.Application, "my-app", undefined, 5000),
        budgetRecord(BudgetScope.Execution, "root-1", undefined, 500),
      ],
      "t-1",
      NOW,
    );
    expect(reserved.size).toBe(0);
    expect(store.findAllByTenantIdAndStatus).not.toHaveBeenCalled();
    expect(store.findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();
    expect(store.findAllPendingByCounters).not.toHaveBeenCalled();
  });

  it("ignores non-pending, unpriced, non-finite, non-positive, and duplicate calls", async () => {
    const store: OutboundReservationStore = {
      findAllByTenantIdAndStatus: vi.fn().mockResolvedValue({
        items: [
          callRecord("k-done", 5, [tenantCounter], OutboundCallStatus.Completed),
          callRecord("k-none", undefined),
          callRecord("k-nan", Number.NaN),
          callRecord("k-inf", Number.POSITIVE_INFINITY),
          callRecord("k-zero", 0),
          callRecord("k-zero", 3),
          callRecord("k-neg", -1),
          callRecord("k-ok", 2.25),
          callRecord("k-ok", 9.99),
        ],
      }),
      findAllByTenantIdAndRootExecutionId: vi.fn(),
      findAllPendingByCounters: vi.fn().mockResolvedValue([]),
    };
    const reserved = await storedReservationsOf(
      store,
      [budgetRecord(BudgetScope.Tenant, "t-1", 10)],
      "t-1",
      NOW,
    );
    expect(
      [...reserved.entries()].map(([id, entry]) => [id, entry.usd, [...entry.counters]]),
    ).toEqual([
      ["k-zero", 3, [tenantKey]],
      ["k-ok", 2.25, [tenantKey]],
    ]);
  });
});

describe("reservedUsdFor, reservedByCounterOf, and reservationCounterKey", () => {
  it("sums stored and local once per key, skips released and invalid entries, filters by counter", () => {
    const stored = new Map<string, ReservedCall>([
      ["shared", { usd: 2, counters: new Set([tenantKey]) }],
      ["released", { usd: 3, counters: new Set([tenantKey]) }],
      ["other", { usd: 4, counters: new Set([appKey]) }],
      ["nan", { usd: Number.NaN, counters: new Set([tenantKey]) }],
      ["zero", { usd: 0, counters: new Set([tenantKey]) }],
      ["neg", { usd: -5, counters: new Set([tenantKey]) }],
    ]);
    const local = new Map<string, ReservedCall>([
      ["shared", { usd: 99, counters: new Set([tenantKey]) }],
      ["zero", { usd: 7, counters: new Set([tenantKey]) }],
      ["local-only", { usd: 1.5, counters: new Set([tenantKey, appKey]) }],
    ]);
    expect(reservedUsdFor(tenantKey, stored, local, new Set(["released"]))).toBe(10.5);
    expect(reservedUsdFor(appKey, stored, local, new Set(["released"]))).toBe(5.5);
    expect(reservedUsdFor(execKey, stored, local, new Set())).toBe(0);
  });

  it("aggregates reserved USD per counter key", () => {
    const reserved = new Map<string, ReservedCall>([
      ["k-1", { usd: 1.5, counters: new Set([tenantKey, appKey]) }],
      ["k-2", { usd: 2.5, counters: new Set([tenantKey]) }],
    ]);
    const totals = reservedByCounterOf(reserved);
    expect(totals.get(tenantKey)).toBe(4);
    expect(totals.get(appKey)).toBe(1.5);
    expect(reservationCounterKey(tenantCounter)).toBe(tenantKey);
  });
});

describe("ReservationHold", () => {
  it("loads stored, holds locally, and releases across stored and local", async () => {
    const hold = new ReservationHold();
    const store: OutboundReservationStore = {
      findAllByTenantIdAndStatus: vi
        .fn()
        .mockResolvedValue({ items: [callRecord("k-stored", 3, [tenantCounter])] }),
      findAllByTenantIdAndRootExecutionId: vi.fn(),
      findAllPendingByCounters: vi.fn().mockResolvedValue([]),
    };
    const records = [budgetRecord(BudgetScope.Tenant, "t-1", 10)];

    const room = () => undefined;
    await hold.load(store, records, "t-1", NOW);
    expect(hold.forCounter(tenantKey)).toBe(3);

    hold.reserve("k-local", 2, [tenantCounter], room);
    expect(hold.forCounter(tenantKey)).toBe(5);

    hold.release("k-stored");
    expect(hold.forCounter(tenantKey)).toBe(2);

    hold.release("k-local");
    expect(hold.forCounter(tenantKey)).toBe(0);

    // Re-holding a released stored key replaces the dropped stored entry with the new local value
    hold.reserve("k-stored", 1.25, [tenantCounter], room);
    expect(hold.forCounter(tenantKey)).toBe(1.25);

    // Reloading drops released local entries while restoring stored ones
    await hold.load(store, records, "t-1", NOW);
    expect(hold.forCounter(tenantKey)).toBe(3);
  });

  /** A hold that read one pending row: "k-1" at `usd` dollars, in `counters`. */
  const loadedWith = async (usd: number, counters: readonly CostCounter[] = [tenantCounter]) => {
    const hold = new ReservationHold();
    const read = vi.fn(() => Promise.resolve({ items: [callRecord("k-1", usd, counters)] }));
    const store: OutboundReservationStore = { ...emptyStore(), findAllByTenantIdAndStatus: read };
    const load = () => hold.load(store, [budgetRecord(BudgetScope.Tenant, "t-1", 10)], "t-1", NOW);
    await load();
    return { hold, load, read };
  };

  it("#1843: another attempt at a higher price is checked without the old one, and takes its place", async () => {
    const { hold } = await loadedWith(3);
    const seen: number[] = [];

    hold.reserve("k-1", 5, [tenantCounter], ({ usd }) => {
      seen.push(usd, hold.forCounter(tenantKey));
      return undefined;
    });

    expect(seen).toEqual([5, 0]);
    expect(hold.forCounter(tenantKey)).toBe(5);
  });

  it("#1843: no room: the error is thrown and the old reservation is as it was", async () => {
    const { hold } = await loadedWith(3);
    const breach = new Error("no room");

    expect(() => hold.reserve("k-1", 5, [tenantCounter], () => breach)).toThrow(breach);

    expect(hold.forCounter(tenantKey)).toBe(3);
  });

  it("#1843: as much reserved already, in the same counters: not asked again; a new period's counter is", async () => {
    const { hold } = await loadedWith(3);
    const room = vi.fn(() => undefined);
    const tomorrow = counter("tenant-daily", BudgetScope.Tenant, "t-1", "2026-10-21");

    hold.reserve("k-1", 3, [tenantCounter], room)();
    expect(room).not.toHaveBeenCalled();
    expect(hold.forCounter(tenantKey)).toBe(3);

    hold.reserve("k-1", 3, [tomorrow], room);
    expect(room).toHaveBeenCalledExactlyOnceWith({ usd: 3, tokens: 0 });
    expect(hold.forCounter(counterKeyOf(tomorrow))).toBe(3);
    expect(hold.forCounter(tenantKey)).toBe(0);
  });

  it("#1843: reserved in some of its counters only: room is asked, and it is reserved in each", async () => {
    const { hold } = await loadedWith(3);
    const room = vi.fn(() => undefined);

    hold.reserve("k-1", 3, [tenantCounter, appCounter], room);

    expect(room).toHaveBeenCalledExactlyOnceWith({ usd: 3, tokens: 0 });
    expect(hold.forCounter(tenantKey)).toBe(3);
    expect(hold.forCounter(appKey)).toBe(3);
  });

  it("#1843: a price of nothing needs no room, even where none is left", () => {
    const hold = new ReservationHold();
    const breachOf = vi.fn(() => new Error("no room"));

    for (const nothing of [0, -1]) hold.reserve("k-1", nothing, [tenantCounter], breachOf)();

    expect(breachOf).not.toHaveBeenCalled();
    expect(hold.forCounter(tenantKey)).toBe(0);
  });

  it("#1843: this pass's own reservation is out of the count while a higher one is checked, and back when there is no room", () => {
    const hold = new ReservationHold();
    hold.reserve("k-1", 2, [tenantCounter], () => undefined);
    const seen: number[] = [];
    const breach = new Error("no room");

    expect(() =>
      hold.reserve("k-1", 5, [tenantCounter], () => {
        seen.push(hold.forCounter(tenantKey));
        return breach;
      }),
    ).toThrow(breach);

    expect(seen).toEqual([0]);
    expect(hold.forCounter(tenantKey)).toBe(2);
  });

  it("#1843: undone, what was reserved before is back: the stored row, or this pass's own", async () => {
    const { hold } = await loadedWith(3);
    const room = () => undefined;

    hold.reserve("k-1", 5, [tenantCounter], room)();
    expect(hold.forCounter(tenantKey)).toBe(3);

    hold.reserve("k-2", 1, [tenantCounter], room);
    hold.reserve("k-2", 4, [tenantCounter], room)();
    expect(hold.forCounter(tenantKey)).toBe(4);

    hold.reserve("k-3", 2, [tenantCounter], room)();
    expect(hold.forCounter(tenantKey)).toBe(4);
  });

  it("#1843: reserved by its row alone, the pass holds it too: a row gone from the next read is still reserved here", async () => {
    const { hold, load, read } = await loadedWith(3);
    const room = vi.fn(() => undefined);
    const undo = hold.reserve("k-1", 3, [tenantCounter], room);
    expect(room).not.toHaveBeenCalled();
    expect(hold.forCounter(tenantKey)).toBe(3);

    read.mockResolvedValue({ items: [] });
    await load();
    expect(hold.forCounter(tenantKey)).toBe(3);

    undo();
    expect(hold.forCounter(tenantKey)).toBe(0);
  });

  it("#1843: released while the rows are read: the row read before is not reserved again", async () => {
    const { hold, load, read } = await loadedWith(3);
    let answer = (): void => undefined;
    read.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => {
            resolve({ items: [callRecord("k-1", 3), callRecord("k-2", 1)] });
          };
        }),
    );
    const loading = load();
    hold.release("k-1");
    answer();
    await loading;
    expect(hold.forCounter(tenantKey)).toBe(1);

    read.mockResolvedValue({ items: [callRecord("k-1", 3)] });
    await load();
    expect(hold.forCounter(tenantKey)).toBe(3);
  });

  it("#1843: undone after a newer read: the row that read found stays", async () => {
    const { hold, load, read } = await loadedWith(3);
    const undo = hold.reserve("k-1", 5, [tenantCounter], () => undefined);
    read.mockResolvedValue({ items: [callRecord("k-1", 4)] });
    await load();
    expect(hold.forCounter(tenantKey)).toBe(5);

    undo();

    expect(hold.forCounter(tenantKey)).toBe(4);
  });
});

describe("BudgetMeter reservations and countersNow", () => {
  const makeMeter = (
    records: readonly ExecutionBudgetRecord[],
    store?: OutboundReservationStore,
  ) => {
    const ledger = new InMemoryCostLedgerRepository();
    const clock = new VirtualClock(NOW);
    const meter = new BudgetMeter(records, ledger, clock, 0, undefined, [], store, "t-1");
    return { ledger, clock, meter };
  };

  it("countersNow returns the current counters for each record", () => {
    const record = budgetRecord(BudgetScope.Tenant, "t-1", 10);
    const { meter } = makeMeter([record]);
    expect(meter.countersNow(NOW)).toEqual([counterOf(record, NOW)]);
  });

  it("reserve holds locally, reduces remaining, ignores invalid/duplicate/budgetless, throws on breach, and releases", () => {
    const record = budgetRecord(BudgetScope.Tenant, "t-1", 10);
    const { meter } = makeMeter([record]);
    const c = meter.countersNow(NOW);

    for (const [key, amount] of [
      ["k-zero", 0],
      ["k-neg", -2],
      ["k-nan", Number.NaN],
      ["k-inf", Number.POSITIVE_INFINITY],
    ] as const) {
      meter.reserve(key, amount, c);
      expect(meter.remaining()).toBe(10);
      // Invalid amounts must not occupy the key either (a valid reserve under it still reduces remaining)
      meter.reserve(key, 6, c);
      expect(meter.remaining()).toBe(4);
      meter.releaseReservation(key);
      expect(meter.remaining()).toBe(10);
    }

    meter.reserve("k-1", 6, c);
    expect(meter.remaining()).toBe(4);
    // Duplicate active key is a no-op (would otherwise breach 6 + 6 > 10)
    meter.reserve("k-1", 6, c);
    expect(meter.remaining()).toBe(4);

    // A second call that pushes over the cap throws LimitError.Budget and does not reserve
    expect(() => {
      meter.reserve("k-2", 5, c);
    }).toThrow(LimitError.Budget);
    expect(meter.remaining()).toBe(4);

    meter.releaseReservation("k-1");
    expect(meter.remaining()).toBe(10);

    // No budgets: reserve is a no-op
    const empty = makeMeter([]);
    empty.meter.reserve("k-empty", 100, c);
    expect(empty.meter.remaining()).toBe(Infinity);
  });

  it("#1843: reserve gives back what undoes it", () => {
    const { meter } = makeMeter([budgetRecord(BudgetScope.Tenant, "t-1", 10)]);

    const undo = meter.reserve("k-1", 6, meter.countersNow(NOW));
    expect(meter.remaining()).toBe(4);
    undo();

    expect(meter.remaining()).toBe(10);
  });

  it("hold reserves past the cap for a call no budget refuses, and gives back what undoes it (#1609)", () => {
    const { meter } = makeMeter([budgetRecord(BudgetScope.Tenant, "t-1", 10)]);
    const c = meter.countersNow(NOW);

    for (const amount of [0, -2, Number.NaN, Number.POSITIVE_INFINITY])
      meter.hold("k-1", amount, c);
    expect(meter.remaining()).toBe(10);
    meter.hold("k-1", 6, c);
    meter.hold("k-1", 1, c);
    expect(meter.remaining()).toBe(4);
    const undo = meter.hold("k-2", 6, c);
    expect(meter.breachIf({ usd: 0, tokens: 0 })).toBeInstanceOf(LimitError.Budget);

    undo();
    expect(meter.remaining()).toBe(4);
    meter.releaseReservation("k-1");
    expect(meter.remaining()).toBe(10);
  });

  const price = (id: string, costUsd: number): UsageRecord => ({
    ...serviceUsageOf({ service: "bank", cost: usd(costUsd) }),
    ledgerKey: { id, madeAt: NOW },
  });

  it("only money spent stops the calls in flight: a price still reserved does not (#1609)", async () => {
    const { meter } = makeMeter([budgetRecord(BudgetScope.Tenant, "t-1", 10)]);
    meter.reserve("sibling", 6, meter.countersNow(NOW));

    meter.tally([price("own", 5)]);
    await meter.settled();
    expect(meter.exhausted.aborted).toBe(false);
    expect(meter.breachIf({ usd: 0, tokens: 0 })).toBeInstanceOf(LimitError.Budget);

    meter.tally([price("model", 5)]);
    expect(meter.exhausted.aborted).toBe(true);
    expect(meter.exhausted.reason).toBeInstanceOf(LimitError.Budget);
  });

  it("a replayed price stops the calls in flight once it is written, and none while its write fails (#1609)", async () => {
    const { ledger, meter } = makeMeter([budgetRecord(BudgetScope.Tenant, "t-1", 10)]);
    const c = meter.countersNow(NOW);
    meter.hold("k-1", 10, c);
    const failing = vi.spyOn(ledger, "saveAll").mockRejectedValue(new Error("store down"));

    await meter.bookOnce(price("p", 10), c, "k-1");
    expect(meter.exhausted.aborted).toBe(false);
    // not booked, so still reserved: nothing new is let through
    expect(meter.breachIf({ usd: 0, tokens: 0 })).toBeInstanceOf(LimitError.Budget);

    failing.mockRestore();
    await meter.bookOnce(price("p", 10), c, "k-1");
    expect(meter.exhausted.aborted).toBe(true);
  });

  it("another execution's spend read back by a write stops nothing in flight: the next check does (#1609)", async () => {
    const { ledger, clock, meter } = makeMeter([budgetRecord(BudgetScope.Tenant, "t-1", 10)]);
    const other = new BudgetMeter(meter.records, ledger, clock, 0);
    other.tally([price("other", 9)]);
    await other.settled();

    meter.tally([price("own", 2)]);
    await meter.settled();

    expect(meter.exhausted.aborted).toBe(false);
    expect(() => {
      meter.check(0, []);
    }).toThrow(LimitError.Budget);
  });

  it("adds stored reservations to ledger spend when checking remaining", async () => {
    const record = budgetRecord(BudgetScope.Tenant, "t-1", 10);
    const store: OutboundReservationStore = {
      findAllByTenantIdAndStatus: vi.fn().mockResolvedValue({
        items: [callRecord("k-stored", 4, [counterOf(record, NOW)])],
      }),
      findAllByTenantIdAndRootExecutionId: vi.fn(),
      findAllPendingByCounters: vi.fn().mockResolvedValue([]),
    };
    const { meter } = makeMeter([record], store);
    await meter.refresh();
    expect(meter.remaining()).toBe(6);
  });
});
