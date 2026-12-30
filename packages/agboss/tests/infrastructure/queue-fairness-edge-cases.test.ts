/**
 * #1616: edge cases for the in-memory and SQLite queue fairness helpers:
 * rebasing at `REBASE_FROM`, pagination cursors, `externalActiveByTenant` validation,
 * `isClaimOf`/`isHeldBy`, `levelRowOf` wide front fallback, and `chargedTenant` guards.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import {
  claimedChildIn,
  claimedIsolatedIn,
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
import {
  activeCountsOf,
  activeSql,
  activeTenantsPageOf,
} from "../../src/infrastructure/sqlite/sqlite-active-tenants.js";
import { isolatedClaimOf } from "../../src/infrastructure/sqlite/sqlite-isolated-claim.js";
import { fairRowOf } from "../../src/infrastructure/sqlite/sqlite-fair-claim.js";
import { lastCountOf } from "../../src/infrastructure/sqlite/sqlite-waiting-tenants.js";
import {
  chargedTenant,
  tenantFilterSql,
} from "../../src/infrastructure/sqlite/sqlite-tenant-queue-state.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { ms } from "../../src/units/index.js";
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

    // limit=3 on 4 open rows distinguishes at(-1) (index 2) from at(+1) (index 1)
    db.childQueue.set(
      treeKeyOf("t-e", "c5"),
      queuedChild("c5", { tenantId: "t-e", status: ExecutionRecordStatus.Queued, queuedAt: T0 }),
    );
    const page3 = openChildrenPageIn(db, 3);
    expect(page3.nextCursor).toBe(treeKeyOf("t-c", "c3"));
    const after3 = openChildrenPageIn(db, 3, page3.nextCursor);
    expect(after3.items.map((i) => i.executionId)).toStrictEqual(["c5"]);

    // Key sorting before "Stryker was here!" ensures default after is ""
    db.childQueue.set(
      treeKeyOf("0-first", "c0"),
      queuedChild("c0", {
        tenantId: "0-first",
        status: ExecutionRecordStatus.Queued,
        queuedAt: T0,
      }),
    );
    expect(openChildrenPageIn(db, 10).items.map((i) => i.executionId)).toContain("c0");
    // limit=0 on non-empty queue omits nextCursor cleanly without throwing
    const emptyPage = openChildrenPageIn(db, 0);
    expect(emptyPage).toStrictEqual({ items: [] });
    expect("nextCursor" in emptyPage).toBe(false);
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
    expect("nextCursor" in runningPageIn(db, 3)).toBe(false);

    // limit=3 on 4 running rows distinguishes at(-1) (index 2) from at(+1) (index 1)
    db.rootQueue.set(
      treeKeyOf("t-e", "r5"),
      queuedRoot("r5", { tenantId: "t-e", status: ExecutionRecordStatus.Running, queuedAt: T0 }),
    );
    const page3 = runningPageIn(db, 3);
    expect(page3.nextCursor).toBe(treeKeyOf("t-c", "r3"));
    expect(runningPageIn(db, 3, page3.nextCursor).items.map((i) => i.executionId)).toStrictEqual([
      "r5",
    ]);

    // Key sorting before "Stryker was here!" ensures default after is ""
    db.rootQueue.set(
      treeKeyOf("0-first", "r0"),
      queuedRoot("r0", {
        tenantId: "0-first",
        status: ExecutionRecordStatus.Running,
        queuedAt: T0,
      }),
    );
    expect(runningPageIn(db, 10).items.map((i) => i.executionId)).toContain("r0");
    // limit=0 on non-empty queue omits nextCursor cleanly without throwing
    const emptyPage = runningPageIn(db, 0);
    expect(emptyPage).toStrictEqual({ items: [] });
    expect("nextCursor" in emptyPage).toBe(false);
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
    // claimedAt === undefined on a running row returns false without throwing
    db.childQueue.set(
      treeKeyOf("t1", "c-noclaim"),
      queuedChild("c-noclaim", {
        tenantId: "t1",
        status: ExecutionRecordStatus.Running,
        instanceId: "i1",
        claimedAt: undefined,
      }),
    );
    expect(requeuedChildIn(db, treeKeyOf("t1", "c-noclaim"), { claimedAt: T0, queuedAt: T0 })).toBe(
      false,
    );
    expect(
      claimedIsolatedIn(db, "missing-key", {
        instanceId: "i1",
        eligibility: undefined,
        fairness: undefined,
        now: T0,
      }),
    ).toBeUndefined();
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

    // Reverse insertion order with identical queuedAt/depth checks fairClaimOrder sorting
    const orderDb = new InMemoryDatabase();
    orderDb.childQueue.set(
      treeKeyOf("t1", "c-b"),
      queuedChild("c-b", {
        tenantId: "t1",
        status: ExecutionRecordStatus.Queued,
        queuedAt: T0,
      }),
    );
    orderDb.childQueue.set(
      treeKeyOf("t1", "c-a"),
      queuedChild("c-a", {
        tenantId: "t1",
        status: ExecutionRecordStatus.Queued,
        queuedAt: T0,
      }),
    );
    expect(
      claimedChildIn(orderDb, {
        instanceId: "i1",
        eligibility: undefined,
        fairness: undefined,
        now: T0,
      })?.executionId,
    ).toBe("c-b");
    orderDb.childQueue.set(
      treeKeyOf("t1", "c-b"),
      queuedChild("c-b", {
        tenantId: "t1",
        status: ExecutionRecordStatus.Queued,
        queuedAt: T0,
      }),
    );
    expect(
      claimedChildIn(orderDb, {
        instanceId: "i1",
        eligibility: undefined,
        fairness: { strategy: Fifo },
        now: T0,
      })?.executionId,
    ).toBe("c-a");

    const isoDb = new InMemoryDatabase();
    isoDb.childQueue.set(
      treeKeyOf("t1", "iso-b"),
      queuedChild("iso-b", {
        tenantId: "t1",
        status: ExecutionRecordStatus.Queued,
        placement: "isolated-worker" as never,
        queuedAt: T0,
      }),
    );
    isoDb.childQueue.set(
      treeKeyOf("t1", "iso-a"),
      queuedChild("iso-a", {
        tenantId: "t1",
        status: ExecutionRecordStatus.Queued,
        placement: "isolated-worker" as never,
        queuedAt: T0,
      }),
    );
    expect(
      listedIsolatedIn(isoDb, 2, {
        eligibility: undefined,
        fairness: { strategy: Fifo },
        now: T0,
      }).map((c) => c.executionId),
    ).toStrictEqual(["iso-a", "iso-b"]);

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
    expect(activeTenantsPageIn(db.rootQueue, { limit: -1 })).toStrictEqual({ items: [] });
    expect(activeTenantsPageIn(db.rootQueue, { limit: 1.5 })).toStrictEqual({ items: [] });
    expect(activeTenantsPageIn(db.rootQueue, { limit: 10 }).items).toStrictEqual(["t-eq", "t-in"]);

    // Running row without claimedAt does not throw
    const noClaimDb = new InMemoryDatabase();
    noClaimDb.rootQueue.set(
      treeKeyOf("t-nc", "r-nc"),
      queuedRoot("r-nc", {
        tenantId: "t-nc",
        status: ExecutionRecordStatus.Running,
        claimedAt: undefined,
      }),
    );
    expect(activeRowsOfQueueIn(noClaimDb, noClaimDb.rootQueue, now).size).toBe(0);

    // Non-positive or non-finite externalActiveByTenant entries are ignored (cap=1 kills ext < 0)
    expect(
      anyUnderCap(db, [{ tenantId: "t-in" }], {
        fairness: {
          strategy: TenantRoundRobin,
          maxConcurrentPerTenant: 1,
          externalActiveByTenant: new Map([["t-in", Number.POSITIVE_INFINITY]]),
        },
        now,
      }),
    ).toBe(false);
    expect(
      anyUnderCap(db, [{ tenantId: "t-in" }], {
        fairness: {
          strategy: TenantRoundRobin,
          maxConcurrentPerTenant: 1,
          externalActiveByTenant: new Map([["t-in", -5]]),
        },
        now,
      }),
    ).toBe(false);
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
            tenantId: "t1",
            tenantWeight: 2,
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

      // activeTenantsPageIn and sqlite activeTenantsPageOf with limit=3 on 4 tenants distinguishes at(-1) from at(+1)
      const mem = new InMemoryDatabase();
      for (const [t, id] of [
        ["a", "r-a"],
        ["b", "r-b"],
        ["c", "r-c"],
        ["d", "r-d"],
      ] as const) {
        mem.rootQueue.set(
          treeKeyOf(t, id),
          queuedRoot(id, { tenantId: t, status: ExecutionRecordStatus.Queued, queuedAt: T0 }),
        );
      }
      expect(activeTenantsPageIn(mem.rootQueue, { limit: 0 })).toStrictEqual({ items: [] });
      expect(activeTenantsPageIn(mem.rootQueue, { limit: 1 })).toStrictEqual({
        items: ["a"],
        nextCursor: "a",
      });
      expect(activeTenantsPageIn(mem.rootQueue, { limit: 4 })).toStrictEqual({
        items: ["a", "b", "c", "d"],
      });
      expect(activeTenantsPageIn(mem.rootQueue, { limit: 3 })).toStrictEqual({
        items: ["a", "b", "c"],
        nextCursor: "c",
      });
      // lease expiry boundary: expiresAt === now is NOT live
      const leaseDb = new InMemoryDatabase();
      leaseDb.executionLeases.set(treeKeyOf("t-exp", "r-exp"), {
        lease: {
          tenantId: "t-exp",
          rootExecutionId: "r-exp",
          holderInstanceId: "i-1",
          token: 1,
          expiresAt: new Date(T0.getTime()),
          remaining: ms(0),
          takenOverFrom: undefined,
        },
        released: false,
      });
      leaseDb.rootQueue.set(
        treeKeyOf("t-exp", "r-exp"),
        queuedRoot("r-exp", {
          tenantId: "t-exp",
          status: ExecutionRecordStatus.Running,
          claimedAt: new Date(T0.getTime() - EXECUTION_LEASE - 1),
          queuedAt: T0,
        }),
      );
      expect(activeRowsOfQueueIn(leaseDb, leaseDb.rootQueue, T0).get("t-exp")).toBeUndefined();

      // sqlite activeTenantsPageOf limit=0, limit=1, exact size, limit=3 on 4 tenants
      expect(activeTenantsPageOf(db, "child_execution_queue", { limit: 0 })).toStrictEqual({
        items: [],
      });
      expect(activeTenantsPageOf(db, "child_execution_queue", { limit: -2 })).toStrictEqual({
        items: [],
      });
      expect(activeTenantsPageOf(db, "child_execution_queue", { limit: 1.5 })).toStrictEqual({
        items: [],
      });
      const sqlPage3 = activeTenantsPageOf(db, "child_execution_queue", { limit: 3 });
      expect(sqlPage3.items).toHaveLength(3);
      expect(sqlPage3.nextCursor).toBe(sqlPage3.items[2]);
      expect(
        activeTenantsPageOf(db, "child_execution_queue", { limit: 1 }).nextCursor,
      ).toBeDefined();
      expect(
        activeTenantsPageOf(db, "child_execution_queue", { limit: 401 }).nextCursor,
      ).toBeUndefined();
      const allSqlTenants = activeTenantsPageOf(db, "child_execution_queue", { limit: 1000 });
      expect(allSqlTenants.nextCursor).toBeUndefined();
      expect(
        activeTenantsPageOf(db, "child_execution_queue", { limit: allSqlTenants.items.length }),
      ).toStrictEqual({ items: allSqlTenants.items });

      // activeSql omits json_each when externalActiveByTenant is absent or has only invalid entries
      const emptyExternal = activeSql(T0.getTime(), {});
      expect(emptyExternal.sql).not.toContain("json_each");
      const badExternal = activeSql(T0.getTime(), {
        externalActiveByTenant: new Map([
          ["a", Number.NaN],
          ["b", Number.POSITIVE_INFINITY],
          ["c", 0],
          ["d", -2],
        ]),
      });
      expect(badExternal.sql).not.toContain("json_each");
      const validExternal = activeSql(T0.getTime(), {
        externalActiveByTenant: new Map([
          ["a", 0],
          ["b", 2],
        ]),
      });
      expect(validExternal.sql).toContain("json_each");
      expect(validExternal.params.at(-1)).toBe(JSON.stringify([["b", 2]]));

      // sqlite lastCountOf for root vs child
      db.prepare(
        "INSERT OR REPLACE INTO queue_waiting_shares (queue, depth, is_weighted, tenants, shares, claims_left) VALUES ('root', 1, 0, 7, 7, 1)",
      ).run();
      expect(lastCountOf(db, "root")).toBe(7);
      expect(lastCountOf(db, "child")).toBe(400);

      // chargedTenant below REBASE_FROM does not subtract systemTime from tenant_queue_state
      db.prepare(
        "INSERT OR REPLACE INTO queue_system_time (queue, depth, virtual_time, updated_at) VALUES ('child', 9, 10, ?)",
      ).run(T0.getTime());
      db.prepare(
        "INSERT OR REPLACE INTO tenant_queue_state (tenant_id, queue, depth, virtual_time, claimed_total, updated_at) VALUES ('t-low', 'child', 9, 50, 1, ?)",
      ).run(T0.getTime());
      chargedTenant(
        db,
        { tenantId: "t-low" },
        { queue: "child", depth: 9 },
        { fairness: { strategy: TenantRoundRobin }, at: T0.getTime() },
      );
      const lowRow = db
        .prepare(
          "SELECT virtual_time FROM tenant_queue_state WHERE tenant_id = 't-low' AND queue = 'child' AND depth = 9",
        )
        .get() as { virtual_time: number };
      expect(lowRow.virtual_time).toBe(1_000_050);

      // isolatedClaimOf with missing row and with fairness === undefined
      expect(
        isolatedClaimOf(conn, {
          tenantId: "t-none",
          executionId: "missing",
          instanceId: "i-1",
          at: T0.getTime(),
        }),
      ).toBeUndefined();
      await children.saveIfAbsent(
        queuedChild("iso-sql", {
          tenantId: "t-iso",
          depth: 2,
          placement: "isolated-worker" as never,
          queuedAt: T0,
        }),
      );
      expect(
        isolatedClaimOf(conn, {
          tenantId: "t-iso",
          executionId: "iso-sql",
          instanceId: "i-1",
          at: T0.getTime(),
          fairness: undefined,
        })?.executionId,
      ).toBe("iso-sql");

      // activeCountsOf uses root_execution_id for held child rows (not execution_id)
      await children.saveIfAbsent(
        queuedChild("c-held", {
          tenantId: "t-held",
          rootExecutionId: "r-held",
          depth: 1,
          queuedAt: T0,
        }),
      );
      db.prepare(
        "UPDATE child_execution_queue SET status = 'running', claimed_at = ? WHERE tenant_id = 't-held' AND execution_id = 'c-held'",
      ).run(T0.getTime());
      db.prepare(
        "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, hold_reason) VALUES ('t-held', 'r-held', 'paused')",
      ).run();
      expect(
        activeCountsOf(db, "child_execution_queue", T0.getTime()).get("t-held"),
      ).toBeUndefined();
      expect(activeCountsOf(db, "root_execution_queue", T0.getTime())).toStrictEqual(new Map());

      // in-memory activeRowsOfQueueIn filters non-positive / non-finite external counts
      expect(
        anyUnderCap(leaseDb, [queuedRoot("r-cap", { tenantId: "t-cap", queuedAt: T0 })], {
          fairness: {
            strategy: TenantRoundRobin,
            maxConcurrentPerTenant: 1,
            externalActiveByTenant: new Map([
              ["t-cap", 0],
              ["t-bad", Number.POSITIVE_INFINITY],
            ]),
          },
          now: T0,
        }),
      ).toBe(true);
    } finally {
      conn.onDestroy();
    }
  });
});

describe("#1609: whether a child can be claimed with no fairness asked", () => {
  const sqliteQueue = () =>
    new SqliteChildExecutionQueueRepository(
      connectionTo(temporarySqlitePath()),
      new VirtualClock(),
      applicationOn(":memory:"),
    );
  const memoryQueue = () =>
    new InMemoryChildExecutionQueueRepository(
      new VirtualClock(),
      applicationOn(":memory:"),
      new InMemoryDatabase(),
    );

  it.each([
    ["in memory", memoryQueue],
    ["SQLite", sqliteQueue],
  ])("%s: a queued one can, none and one at work cannot", async (_name, make) => {
    const queue = make();

    expect(await queue.hasClaimable()).toBe(false);
    await queue.saveIfAbsent(queuedChild("c-1"));
    expect(await queue.hasClaimable()).toBe(true);
    await queue.claimFirstByStatusQueuedOrderByDepthDesc();
    expect(await queue.hasClaimable()).toBe(false);
  });
});
