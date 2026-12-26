/**
 * #1616: edge cases for the in-memory and SQLite queue fairness helpers:
 * rebasing at `REBASE_FROM`, pagination cursors, `externalActiveByTenant` validation,
 * `isClaimOf`/`isHeldBy`, `levelRowOf` wide front fallback, and `chargedTenant` guards.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import {
  endedChildIn,
  listedIsolatedIn,
  openChildrenPageIn,
  requeuedChildIn,
  savedChildIn,
} from "../../src/infrastructure/in-memory-child-queue-ops.js";
import {
  chargedIn,
  givenBackIn,
  prunedLevels,
} from "../../src/infrastructure/in-memory-queue-levels.js";
import {
  isClaimOf,
  isHeldBy,
  runningPageIn,
} from "../../src/infrastructure/in-memory-root-queue-claims.js";
import {
  activeRowsOfQueueIn,
  activeTenantsPageIn,
  anyUnderCap,
  waitingShares,
} from "../../src/infrastructure/in-memory-tenant-queue.js";
import { REBASE_FROM, rebasedTime } from "../../src/infrastructure/tenant-fairness.js";
import { fairRowOf } from "../../src/infrastructure/sqlite/sqlite-fair-claim.js";
import {
  chargedTenant,
  tenantFilterSql,
} from "../../src/infrastructure/sqlite/sqlite-tenant-queue-state.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const { Fifo, TenantRoundRobin, TenantWeighted, TenantLeastInFlight } = QueueBalancingStrategy;
const T0 = new Date("2026-01-01T00:00:00Z");

describe("#1616: in-memory queue pagination, guards, and active counts", () => {
  it("openChildrenPageIn filters open rows, orders by bytes, paginates with cursor, and omits cursor on last page", () => {
    const db = new InMemoryDatabase();
    for (const [tenantId, executionId, status] of [
      ["t-b", "c1", ExecutionRecordStatus.Queued],
      ["t-a", "c2", ExecutionRecordStatus.Running],
      ["t-c", "c3", ExecutionRecordStatus.Queued],
      ["t-d", "c4", ExecutionRecordStatus.Answered],
    ] as const) {
      db.childQueue.set(
        treeKeyOf(tenantId, executionId),
        queuedChild(executionId, { tenantId, status, queuedAt: T0 }),
      );
    }

    const first = openChildrenPageIn(db, 2);
    expect(first.items.map((i) => i.executionId)).toStrictEqual(["c2", "c1"]);
    expect(first.nextCursor).toBeDefined();
    const second = openChildrenPageIn(db, 2, first.nextCursor);
    expect(second.items.map((i) => i.executionId)).toStrictEqual(["c3"]);
    expect("nextCursor" in second).toBe(false);
    expect(openChildrenPageIn(db, 3).nextCursor).toBeUndefined();
  });

  it("runningPageIn filters running rows, orders by UTF-8 bytes, and paginates accurately", () => {
    const db = new InMemoryDatabase();
    for (const [tenantId, executionId, status] of [
      ["t-b", "r1", ExecutionRecordStatus.Running],
      ["t-a", "r2", ExecutionRecordStatus.Running],
      ["t-c", "r3", ExecutionRecordStatus.Running],
      ["t-d", "r4", ExecutionRecordStatus.Queued],
    ] as const) {
      db.rootQueue.set(
        treeKeyOf(tenantId, executionId),
        queuedRoot(executionId, { tenantId, status, queuedAt: T0 }),
      );
    }
    const first = runningPageIn(db, 2);
    expect(first.items.map((i) => i.executionId)).toStrictEqual(["r2", "r1"]);
    expect(first.nextCursor).toBeDefined();
    const second = runningPageIn(db, 2, first.nextCursor);
    expect(second.items.map((i) => i.executionId)).toStrictEqual(["r3"]);
    expect("nextCursor" in second).toBe(false);
  });

  it("isClaimOf, isHeldBy, requeuedChildIn, endedChildIn, listedIsolatedIn, and savedChildIn refusal", () => {
    const root = queuedRoot("r1", { tenantId: "t1", status: ExecutionRecordStatus.Running });
    expect(isClaimOf(T0)(root)).toBe(false);
    expect(isClaimOf(T0)({ ...root, claimedAt: T0 })).toBe(true);
    expect(isHeldBy("i1")({ ...root, instanceId: "i1" })).toBe(true);
    expect(isHeldBy("i1")({ ...root, instanceId: "i2" })).toBe(false);

    const db = new InMemoryDatabase();
    const key = treeKeyOf("t1", "c1");
    expect(requeuedChildIn(db, key, { claimedAt: T0, queuedAt: T0 })).toBe(false);
    expect(
      endedChildIn(db, key, {
        status: ExecutionRecordStatus.Answered,
        instanceId: "i1",
        at: T0,
      }),
    ).toBe(false);

    db.childQueue.set(
      key,
      queuedChild("c1", {
        tenantId: "t1",
        status: ExecutionRecordStatus.Running,
        instanceId: "i1",
        claimedAt: T0,
      }),
    );
    expect(requeuedChildIn(db, key, { claimedAt: new Date(T0.getTime() + 1), queuedAt: T0 })).toBe(
      false,
    );
    expect(
      endedChildIn(db, key, {
        status: ExecutionRecordStatus.Answered,
        instanceId: "other",
        at: T0,
      }),
    ).toBe(false);

    for (const id of ["i1", "i2", "i3"]) {
      db.childQueue.set(
        treeKeyOf("t1", id),
        queuedChild(id, {
          tenantId: "t1",
          status: ExecutionRecordStatus.Queued,
          placement: "isolated-worker" as never,
          queuedAt: T0,
        }),
      );
    }
    expect(
      listedIsolatedIn(db, 2, { eligibility: undefined, fairness: undefined, now: T0 }),
    ).toHaveLength(2);

    db.treeFences.set(treeKeyOf("t-gone", "root-gone"), {
      tenantId: "t-gone",
      rootExecutionId: "root-gone",
      erasedAt: T0,
    } as never);
    expect(() =>
      savedChildIn(db, queuedChild("c-gone", { tenantId: "t-gone", rootExecutionId: "root-gone" })),
    ).toThrow("saveQueuedChild");
  });

  it("activeRowsOfQueueIn respects exact lease and claimedAt boundaries; activeTenantsPageIn checks limit and statuses", () => {
    const db = new InMemoryDatabase();
    const now = new Date(T0.getTime() + EXECUTION_LEASE);
    db.rootQueue.set(
      treeKeyOf("t-eq", "r1"),
      queuedRoot("r1", {
        tenantId: "t-eq",
        status: ExecutionRecordStatus.Running,
        claimedAt: T0,
      }),
    );
    db.rootQueue.set(
      treeKeyOf("t-in", "r2"),
      queuedRoot("r2", {
        tenantId: "t-in",
        status: ExecutionRecordStatus.Running,
        claimedAt: new Date(T0.getTime() + 1),
      }),
    );
    expect([...activeRowsOfQueueIn(db, db.rootQueue, now).entries()]).toStrictEqual([["t-in", 1]]);

    expect(activeTenantsPageIn(db.rootQueue, { limit: 0 })).toStrictEqual({ items: [] });
    expect(activeTenantsPageIn(db.rootQueue, { limit: 1.5 })).toStrictEqual({ items: [] });
    expect(activeTenantsPageIn(db.rootQueue, { limit: 10 }).items).toStrictEqual(["t-eq", "t-in"]);

    // Non-positive or non-finite externalActiveByTenant entries are ignored
    expect(
      anyUnderCap(db, [{ tenantId: "t-in" }], {
        fairness: {
          strategy: TenantRoundRobin,
          maxConcurrentPerTenant: 2,
          externalActiveByTenant: new Map([["t-in", Number.POSITIVE_INFINITY]]),
        },
        now,
      }),
    ).toBe(true);
    expect(
      anyUnderCap(db, [{ tenantId: "t-in" }], {
        fairness: {
          strategy: TenantRoundRobin,
          maxConcurrentPerTenant: 2,
          externalActiveByTenant: new Map([["t-in", 0]]),
        },
        now,
      }),
    ).toBe(true);
    expect(
      anyUnderCap(db, [{ tenantId: "t-in" }], {
        fairness: {
          strategy: TenantRoundRobin,
          maxConcurrentPerTenant: 2,
          externalActiveByTenant: new Map([["t-in", -5]]),
        },
        now,
      }),
    ).toBe(true);
    expect(
      anyUnderCap(db, [{ tenantId: "t-in" }], {
        fairness: {
          strategy: TenantRoundRobin,
          maxConcurrentPerTenant: 2,
          externalActiveByTenant: new Map([["t-in", 1]]),
        },
        now,
      }),
    ).toBe(false);
  });

  it("waitingShares skips erased and shadow rows and picks earliest row weight; rebasing works at REBASE_FROM", () => {
    expect(
      waitingShares(
        [
          {
            tenantId: "t1",
            tenantWeight: 3,
            status: ExecutionRecordStatus.Queued,
            queuedAt: new Date(T0.getTime() + 10),
            executionId: "a",
          },
          {
            tenantId: "t1",
            tenantWeight: 5,
            status: ExecutionRecordStatus.Queued,
            queuedAt: T0,
            executionId: "b",
          },
          {
            tenantId: "t-erased",
            tenantWeight: 9,
            status: ExecutionRecordStatus.Queued,
            erased: true,
            queuedAt: T0,
            executionId: "c",
          },
          {
            tenantId: "t-shadow",
            tenantWeight: 9,
            status: ExecutionRecordStatus.Queued,
            isShadowDryRun: true,
            queuedAt: T0,
            executionId: "d",
          },
        ],
        TenantWeighted,
      ),
    ).toBe(5);

    expect(rebasedTime(REBASE_FROM + 42, REBASE_FROM)).toBe(42);
    expect(rebasedTime(10, REBASE_FROM)).toBe(0);

    const db = new InMemoryDatabase();
    db.queueLevels.set("root:1", {
      systemTime: REBASE_FROM,
      updatedAt: T0,
      tenants: new Map([
        ["t1", { virtualTime: REBASE_FROM + 100, claimedTotal: 1, updatedAt: T0 }],
      ]),
    });
    const charge = chargedIn(
      db,
      { tenantId: "t1" },
      { queue: "root", depth: 1 },
      { fairness: { strategy: TenantRoundRobin }, now: T0, waiting: 1 },
    );
    expect(db.queueLevels.get("root:1")?.tenants.get("t1")?.virtualTime).toBe(100 + charge);
    givenBackIn(db, "root", { tenantId: "t1", fairCharge: charge });
    expect(db.queueLevels.get("root:1")?.tenants.get("t1")?.virtualTime).toBe(100);
    db.rootQueue.set(
      treeKeyOf("t-erased", "r1"),
      queuedRoot("r1", { tenantId: "t-erased", erased: true, queuedAt: T0 }),
    );
    prunedLevels(db, new Date(T0.getTime() + 1000));
    expect(db.queueLevels.has("root:1")).toBe(false);
  });
});

describe("#1616: sqlite fair-claim and tenant-queue-state edge cases", () => {
  it("tenantFilterSql omits NOT IN when excludeTenantIds is empty; chargedTenant rebases at REBASE_FROM and skips Fifo/shadow", async () => {
    expect(
      tenantFilterSql({ strategy: TenantRoundRobin, excludeTenantIds: [] }, "w"),
    ).toStrictEqual({ sql: "", params: [] });

    const path = temporarySqlitePath();
    const conn = connectionTo(path);
    const db = conn.database;
    try {
      const children = new SqliteChildExecutionQueueRepository(
        conn,
        new VirtualClock(T0),
        applicationOn(path, "i-1"),
      );
      await children.saveIfAbsent(queuedChild("c0", { tenantId: "t0", depth: 2, queuedAt: T0 }));
      expect(
        chargedTenant(
          db,
          { tenantId: "t0" },
          { queue: "child", depth: 2 },
          { fairness: undefined, at: T0.getTime() },
        ),
      ).toBeUndefined();
      expect(
        chargedTenant(
          db,
          { tenantId: "t0" },
          { queue: "child", depth: 2 },
          { fairness: { strategy: Fifo }, at: T0.getTime() },
        ),
      ).toBeUndefined();
      expect(
        chargedTenant(
          db,
          { tenantId: "t0", isShadowDryRun: true },
          { queue: "child", depth: 2 },
          { fairness: { strategy: TenantRoundRobin }, at: T0.getTime() },
        ),
      ).toBeUndefined();

      db.prepare(
        "INSERT OR REPLACE INTO queue_system_time (queue, depth, virtual_time, updated_at) VALUES ('child', 2, ?, ?)",
      ).run(REBASE_FROM, T0.getTime());
      db.prepare(
        "INSERT OR REPLACE INTO tenant_queue_state (tenant_id, queue, depth, virtual_time, claimed_total, updated_at) VALUES ('t0', 'child', 2, ?, 1, ?)",
      ).run(REBASE_FROM + 50, T0.getTime());
      chargedTenant(
        db,
        { tenantId: "t0" },
        { queue: "child", depth: 2 },
        { fairness: { strategy: TenantRoundRobin }, at: T0.getTime() },
      );
      const row = db
        .prepare(
          "SELECT virtual_time FROM tenant_queue_state WHERE tenant_id = 't0' AND queue = 'child' AND depth = 2",
        )
        .get() as { virtual_time: number };
      expect(row.virtual_time).toBe(1_000_050);

      // Wide front fallback in levelRowOf: 400 queued rows, first 32 tenants ahead of V
      for (let i = 1; i <= 400; i += 1) {
        await children.saveIfAbsent(
          queuedChild(`c${String(i).padStart(4, "0")}`, {
            tenantId: `t${String(i)}`,
            depth: 2,
            queuedAt: new Date(T0.getTime() + i),
          }),
        );
      }
      for (let i = 0; i < 32; i += 1) {
        db.prepare(
          "INSERT OR REPLACE INTO tenant_queue_state (tenant_id, queue, depth, virtual_time, claimed_total, updated_at) VALUES (?, 'child', 2, ?, 1, ?)",
        ).run(`t${String(i)}`, REBASE_FROM + 1000, T0.getTime());
      }
      db.prepare(
        "INSERT OR REPLACE INTO queue_system_time (queue, depth, virtual_time, updated_at) VALUES ('child', 2, 10, ?)",
      ).run(T0.getTime());
      db.prepare(
        "INSERT OR REPLACE INTO queue_waiting_shares (queue, depth, is_weighted, tenants, shares, claims_left) VALUES ('child', 2, 0, 400, 400, 10)",
      ).run();
      const picked = fairRowOf(
        db,
        { table: "child_execution_queue", eligible: { sql: "", params: [] } },
        { strategy: TenantRoundRobin },
        T0.getTime(),
      ) as { execution_id: string } | undefined;
      expect(picked?.execution_id).toBe("c0032");
      expect(
        fairRowOf(
          db,
          { table: "child_execution_queue", eligible: { sql: "", params: [] } },
          { strategy: TenantLeastInFlight },
          T0.getTime(),
        ),
      ).toBeDefined();
    } finally {
      conn.onDestroy();
    }
  });
});
