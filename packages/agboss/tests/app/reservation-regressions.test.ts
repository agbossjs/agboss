/**
 * Regression tests for #1843 (price reservation, booking durability, bounds, erasure)
 * and #1934 (compensation registry lifetime races).
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BudgetPeriod, BudgetScope } from "../../src/budgets/budget.js";
import { storedReservationsOf } from "../../src/budgets/budget-reservations.js";
import { BudgetMeter } from "../../src/budgets/execution-budgets.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import {
  bookCompletedTreePrices,
  bookSettledCallPrice,
} from "../../src/app/settle-price-booking.js";
import { liftedOnceSettled } from "../../src/app/hold-of-calls.js";
import { CompensationRegistry } from "../../src/flow/runtime/compensation/registry.js";
import { CompensationEntryStatus, type CompensationEntry } from "../../src/flow/compensation.js";
import { systemClock } from "../../src/infrastructure/clock.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteOutboundCallRepository } from "../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../../src/infrastructure/outbound-call.repository.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import {
  unknownCallOf,
  normalizedArgsDigestOf,
  repeatGuardChecked,
} from "../../src/graph/agent-loop/repeat-guard.js";
import { PreparedFrom } from "../../src/graph/agent-loop/state.js";
import { defineTool } from "../../src/tools/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { keyOf, leaseOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { intentOf } from "../../src/testing/contracts/outbound-call-data.js";
import { usd } from "../../src/units/index.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import type { AgentLoopDeps } from "../../src/graph/agent-loop/deps.js";
import type { AgentLoopStateType } from "../../src/graph/agent-loop/state.js";

const quietLog = (): FrameworkLog => ({
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
});

const testAppContext = () =>
  applicationContextOf({
    name: "review-app",
    version: "1.0.0",
    instanceId: "i-1",
    startedAt: new Date(0),
    profiles: ["test"],
  });

const makeMemoryStores = () => {
  const clock = storeClockOf(new VirtualClock());
  const db = new InMemoryDatabase();
  const leases = new InMemoryExecutionLeaseRepository(clock, testAppContext(), db);
  const calls = new InMemoryOutboundCallRepository(clock, db, leases);
  return { calls, leases };
};

const tenantRecord = (maxSpend?: number, maxTokens?: number) => ({
  budget: { name: "tenant-daily" },
  scope: BudgetScope.Tenant,
  period: BudgetPeriod.Day,
  key: "default",
  ...(maxSpend === undefined ? {} : { maxSpend }),
  ...(maxTokens === undefined ? {} : { maxTokens }),
});

const appRecord = (maxSpend = 10) => ({
  budget: { name: "app-daily" },
  scope: BudgetScope.Application,
  period: BudgetPeriod.Day,
  key: "my-app",
  maxSpend,
});

describe("#1843: booking durability", () => {
  it("bookSettledCallPrice rethrows on ledger failure so the caller knows booking did not finish", async () => {
    const log = quietLog();
    const saveAll = vi
      .fn()
      .mockRejectedValueOnce(new Error("ledger down"))
      .mockResolvedValueOnce(undefined);
    const call = asFixture<OutboundCallRecord>({
      name: "charge",
      operation: "charge",
      target: "stripe",
      idempotencyKey: "k-1",
      executionId: "exec-1",
      tenantId: "default",
      status: OutboundCallStatus.Completed,
      endedAt: "2026-01-01T00:00:00.000Z",
      cost: {
        usd: 0.75,
        ledgerId: "outbound:k-1:price",
        service: "outbound:stripe",
        counters: [
          {
            budget: "tenant-daily",
            scope: BudgetScope.Tenant,
            key: "default",
            period: "2026-01-01",
          },
        ],
      },
    });
    await expect(
      bookSettledCallPrice(
        { costLedger: { saveAll }, log },
        call,
        "executed",
        "2026-01-01T00:00:00.000Z",
      ),
    ).rejects.toThrow("ledger down");
    // retry books once
    await bookSettledCallPrice(
      { costLedger: { saveAll }, log },
      call,
      "executed",
      "2026-01-01T00:00:00.000Z",
    );
    expect(saveAll).toHaveBeenCalledTimes(2);
  });

  it("bookCompletedTreePrices books a Completed priced call whose prior process died before bookCallCost, and skips refused A2A calls", async () => {
    const { calls, leases } = makeMemoryStores();
    const ledger = new InMemoryCostLedgerRepository();
    const lease = await leaseOf({ leases }, "exec-crash");
    const kPaid = keyOf(lease, "paid");
    const kRefused = keyOf(lease, "refused-a2a");
    const counter = {
      budget: "tenant-daily",
      scope: BudgetScope.Tenant,
      key: "default",
      period: "2026-12-25",
    };

    await calls.saveIfAbsent(
      kPaid,
      intentOf(kPaid, {
        idempotencyKey: "k-paid",
        cost: {
          usd: 1.5,
          ledgerId: "outbound:k-paid:price",
          service: "outbound:stripe",
          counters: [counter],
        },
      }),
    );
    await calls.markCompleted(kPaid, "owner-1", '{"ok":true}', null);

    await calls.saveIfAbsent(
      kRefused,
      intentOf(kRefused, {
        idempotencyKey: "k-ref",
        cost: { usd: 2, ledgerId: "a2a:msg-1:price", service: "a2a:peer", counters: [counter] },
      }),
    );
    await calls.markCompleted(kRefused, "owner-1", '{"kind":"task","refused":true}', null);

    await bookCompletedTreePrices(
      { costLedger: ledger, outboundCalls: calls, log: quietLog() },
      { tenantId: "default", rootExecutionId: lease.rootExecutionId },
    );
    // Calling again is idempotent by ledgerId
    await bookCompletedTreePrices(
      { costLedger: ledger, outboundCalls: calls, log: quietLog() },
      { tenantId: "default", rootExecutionId: lease.rootExecutionId },
    );
    expect((await ledger.findUsageByCounter(counter)).spent).toBe(usd(1.5));
  });

  it("liftedOnceSettled books Completed priced calls before lifting the hold", async () => {
    const { calls, leases } = makeMemoryStores();
    const ledger = new InMemoryCostLedgerRepository();
    const lease = await leaseOf({ leases }, "exec-lift");
    const kPaid = keyOf(lease, "paid");
    const counter = {
      budget: "tenant-daily",
      scope: BudgetScope.Tenant,
      key: "default",
      period: "2026-12-25",
    };
    await calls.saveIfAbsent(
      kPaid,
      intentOf(kPaid, {
        idempotencyKey: "k-lift",
        cost: {
          usd: 0.9,
          ledgerId: "outbound:k-lift:price",
          service: "outbound:stripe",
          counters: [counter],
        },
      }),
    );
    await calls.markCompleted(kPaid, "owner-1", '{"ok":true}', null);
    const tree = { tenantId: "default", rootExecutionId: lease.rootExecutionId };
    const order: string[] = [];
    const saveAll = ledger.saveAll.bind(ledger);
    const spyLedger = {
      saveAll: async (...args: Parameters<typeof saveAll>) => {
        order.push("book");
        await saveAll(...args);
      },
    };
    const trees = {
      findByIdInTree: vi.fn((_tree: unknown, key: string) =>
        Promise.resolve(
          key === "@agboss/effects-unknown/0"
            ? {
                of: lease.rootExecutionId,
                effects: [{ name: "paid", callId: "k-lift", executionId: lease.rootExecutionId }],
              }
            : undefined,
        ),
      ),
      saveIfAbsentInTree: vi.fn(),
      replaceInTree: vi.fn(),
      deleteInTree: vi.fn(),
      findAllInTree: vi.fn(),
      deleteAllInTree: vi.fn(),
      ping: vi.fn(),
    };
    const surface = asFixture<Parameters<typeof liftedOnceSettled>[0]>({
      leases: {
        pauseOf: vi.fn().mockResolvedValue({
          hold: { reason: HoldReason.EffectOutcomeUnknown, holdEpoch: 1, heldAt: 1, liftAt: null },
        }),
        latchHoldLift: vi.fn().mockResolvedValue({ holdEpoch: 1, heldAt: 1, liftAt: 2 }),
        clearFrameworkHold: vi.fn().mockImplementation(() => {
          order.push("lift");
          return Promise.resolve(true);
        }),
      },
      pauses: { findAllByTenantIdAndRootExecutionId: vi.fn().mockResolvedValue([]) },
      trees,
      calls,
      costLedger: spyLedger,
      log: quietLog(),
      records: { findByTenantIdAndRunId: vi.fn().mockResolvedValue(undefined) },
      clock: systemClock,
    });
    const lifted = await liftedOnceSettled(surface, tree, {
      actor: { id: "ada" },
      operatorReason: "settled",
    });
    expect(lifted).toBe(true);
    expect(order).toEqual(["book", "lift"]);
    expect((await ledger.findUsageByCounter(counter)).spent).toBe(usd(0.9));
  });
});

describe("#1843: reservations, ordering and erasure", () => {
  it("Q3: skips scanning tenant pending calls for token-only budgets", async () => {
    const findAllByTenantIdAndStatus = vi.fn();
    const findAllByTenantIdAndRootExecutionId = vi.fn();
    const findAllPendingByCounters = vi.fn();
    const reserved = await storedReservationsOf(
      { findAllByTenantIdAndStatus, findAllByTenantIdAndRootExecutionId, findAllPendingByCounters },
      [tenantRecord(undefined, 1000)],
      "default",
      new Date("2026-12-25T12:00:00.000Z"),
    );
    expect(reserved.size).toBe(0);
    expect(findAllByTenantIdAndStatus).not.toHaveBeenCalled();
    expect(findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();
    expect(findAllPendingByCounters).not.toHaveBeenCalled();
  });

  it("Q4a: sees same-tenant pending calls for an Application dollar budget via findAllPendingByCounters without a tenant scan", async () => {
    const { calls, leases } = makeMemoryStores();
    const lease = await leaseOf({ leases }, "exec-app-only");
    const k = keyOf(lease, "app-charge");
    await calls.saveIfAbsent(
      k,
      intentOf(k, {
        idempotencyKey: "k-app",
        cost: {
          usd: 6,
          ledgerId: "outbound:k-app:price",
          service: "outbound:payments",
          counters: [
            {
              budget: "app-daily",
              scope: BudgetScope.Application,
              key: "my-app",
              period: "2026-12-25",
            },
          ],
        },
      }),
    );
    const tenantScan = vi.spyOn(calls, "findAllByTenantIdAndStatus");
    const reserved = await storedReservationsOf(
      calls,
      [appRecord(10)],
      "default",
      new Date("2026-12-25T12:00:00.000Z"),
    );
    expect(tenantScan).not.toHaveBeenCalled();
    expect(reserved.get("k-app")?.usd).toBe(6);
  });

  it("Q4b: refuses a second tenant's call that would overspend an Application dollar cap with another tenant's pending call (including identical idempotencyKey)", async () => {
    const now = new Date("2026-12-25T12:00:00.000Z");
    const clock = new VirtualClock(now);
    const storeClock = storeClockOf(clock);
    const db = new InMemoryDatabase();
    const leases = new InMemoryExecutionLeaseRepository(storeClock, testAppContext(), db);
    const calls = new InMemoryOutboundCallRepository(storeClock, db, leases);
    const ledger = new InMemoryCostLedgerRepository();

    const leaseA = await leaseOf({ leases }, "exec-a", undefined, "tenant-a");
    const keyA = keyOf(leaseA, "charge", "shared-idempotency-key");
    const appCounter = {
      budget: "app-daily",
      scope: BudgetScope.Application,
      key: "my-app",
      period: "2026-12-25",
    };
    await calls.saveIfAbsent(
      keyA,
      intentOf(keyA, {
        idempotencyKey: "shared-idempotency-key",
        cost: {
          usd: 80,
          ledgerId: "outbound:tenant-a:price",
          service: "outbound:payments",
          counters: [appCounter],
        },
      }),
    );

    const meterB = new BudgetMeter(
      [appRecord(100)],
      ledger,
      clock,
      0,
      undefined,
      [],
      calls,
      "tenant-b",
    );
    await meterB.refresh();
    expect(meterB.remaining()).toBe(20);
    expect(() => {
      meterB.reserve("shared-idempotency-key", 80, [appCounter]);
    }).toThrow(LimitError.Budget);
  });

  it("Q5: erasing a pending priced call clears its cost so it cannot stay reserved forever", async () => {
    const { calls, leases } = makeMemoryStores();
    const lease = await leaseOf({ leases }, "exec-erase-pending");
    const k = keyOf(lease, "erased-charge");
    await calls.saveIfAbsent(
      k,
      intentOf(k, {
        idempotencyKey: "k-erase",
        cost: {
          usd: 5,
          ledgerId: "outbound:k-erase:price",
          service: "outbound:payments",
          counters: [
            {
              budget: "tenant-daily",
              scope: BudgetScope.Tenant,
              key: "default",
              period: "2026-12-25",
            },
          ],
        },
      }),
    );
    await calls.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "default" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    const reserved = await storedReservationsOf(
      calls,
      [tenantRecord(10)],
      "default",
      new Date("2026-12-25T12:00:00.000Z"),
    );
    expect(reserved.size).toBe(0);
  });

  it("Q5: erasing a pending priced call on SQLite clears its cost so it cannot stay reserved forever", async () => {
    const clock = storeClockOf(new VirtualClock());
    const conn = connectionTo(temporarySqlitePath());
    const leases = new SqliteExecutionLeaseRepository(conn, clock, testAppContext());
    const calls = new SqliteOutboundCallRepository(conn, clock);
    const lease = await leaseOf({ leases }, "exec-erase-sqlite");
    const k = keyOf(lease, "erased-sqlite");
    await calls.saveIfAbsent(
      k,
      intentOf(k, {
        idempotencyKey: "k-erase-sq",
        cost: {
          usd: 5,
          ledgerId: "outbound:k-erase-sq:price",
          service: "outbound:payments",
          counters: [
            {
              budget: "tenant-daily",
              scope: BudgetScope.Tenant,
              key: "default",
              period: "2026-12-25",
            },
          ],
        },
      }),
    );
    await calls.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "default" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    const reserved = await storedReservationsOf(
      calls,
      [tenantRecord(10)],
      "default",
      new Date("2026-12-25T12:00:00.000Z"),
    );
    expect(reserved.size).toBe(0);
  });

  it("Q5: BudgetMeter loads pending reservations (including findAllPendingByCounters) before reading the ledger so no transient undercount occurs", async () => {
    const order: string[] = [];
    const ledger = new InMemoryCostLedgerRepository();
    const origFind = ledger.findUsageByCounter.bind(ledger);
    ledger.findUsageByCounter = (counter) => {
      order.push("ledger");
      return origFind(counter);
    };
    const store = {
      findAllByTenantIdAndStatus: () => {
        order.push("reservations");
        return Promise.resolve({ items: [] });
      },
      findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]),
      findAllPendingByCounters: () => {
        order.push("app-reservations");
        return Promise.resolve([]);
      },
    };
    const meter = new BudgetMeter(
      [tenantRecord(10), appRecord(100)],
      ledger,
      systemClock,
      0,
      undefined,
      [],
      store,
      "default",
    );
    await meter.refresh();
    expect(order).toEqual(["reservations", "app-reservations", "ledger", "ledger"]);
  });
});

describe("#1843: repeat guard defaults and multiple unknown calls", () => {
  it("normalizes schema defaults so omitting and supplying a default argument match", () => {
    const schema = z.object({ a: z.number(), currency: z.string().default("USD") });
    expect(normalizedArgsDigestOf({ a: 1 }, schema)).toBe(
      normalizedArgsDigestOf({ a: 1, currency: "USD" }, schema),
    );
  });

  it("keeps all unknown outbound callIds and refuses retry until ALL are settled as not executed", async () => {
    const unknown = unknownCallOf(
      undefined,
      new Map([
        ["s1", "k-1"],
        ["s2", "k-2"],
      ]),
    );
    expect(unknown).toEqual({ callId: "k-1", callIds: ["k-1", "k-2"] });

    const payTool = defineTool({
      name: "pay",
      description: "Pay",
      input: z.object({ a: z.number() }),
      output: z.object({ ok: z.boolean() }),
      run: () => Promise.resolve({ ok: true }),
    });
    const digest = normalizedArgsDigestOf({ a: 1 }, payTool.input);
    const state = asFixture<AgentLoopStateType>({
      unsettledCalls: [
        {
          tool: "pay",
          argsDigest: digest,
          why: "unknown-outcome",
          callId: "k-1",
          callIds: ["k-1", "k-2"],
        },
      ],
    });
    const prepared = {
      tool: "pay",
      argsDigest: digest,
      args: { a: 1 },
      from: PreparedFrom.Model,
      kind: "ready" as const,
      shown: { a: 1 },
    };
    const onlyFirstSettled = asFixture<AgentLoopDeps>({
      isCallNotExecuted: (id: string) => Promise.resolve(id === "k-1"),
    });
    const refused = await repeatGuardChecked(state, onlyFirstSettled, prepared, payTool);
    expect(refused.kind).toBe("replied");

    const bothSettled = asFixture<AgentLoopDeps>({
      isCallNotExecuted: () => Promise.resolve(true),
    });
    const allowed = await repeatGuardChecked(state, bothSettled, prepared, payTool);
    expect(allowed.kind).toBe("ready");
  });
});

describe("#1843: #1934 compensation registry safety", () => {
  it("keeps child entries while a root pass is active and drops them once both leave", () => {
    const registry = new CompensationRegistry();
    const tree = { tenantId: "default", rootExecutionId: "root-1" };
    const leaveChild = registry.enterChild(tree, "child-scope");
    registry.write(
      tree,
      [
        asFixture<CompensationEntry>({
          key: "e-1",
          executionId: "child-1",
          action: "book",
          sequence: 1,
          status: CompensationEntryStatus.Open,
          compensated: asFixture({ nodeId: "book", visitNumber: 1 }),
          compensator: "unbook",
          input: {},
        }),
      ],
      "child-scope",
    );
    const leaveRoot = registry.enterRoot(tree);
    leaveChild();
    // Root still holds the tree: mirrored child entry stays available
    expect(registry.entriesOf(tree, () => true)).toHaveLength(1);
    registry.forget(tree);
    leaveRoot();
    expect(registry.trackedTrees).toBe(0);
  });
});
