/**
 * Unit tests for `resume` store helpers: `servedBuildStore`/`stampGuardsOn`,
 * `queuedSnapshotsIn`, `forgetting` (`builds-forget.ts`), and `stamps` (`builds-stamp.ts`).
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { queuedSnapshotsIn } from "../../src/infrastructure/queued-snapshots.js";
import {
  servedBuildStore,
  stampGuardsOn,
} from "../../src/infrastructure/sqlite/sqlite-served-builds.js";
import type { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { forgetting } from "../../src/turns/builds-forget.js";
import { stamps } from "../../src/turns/builds-stamp.js";
import type { BuildStore } from "../../src/turns/index.js";
import { asFixture } from "../helpers/as-fixture.js";

describe("servedBuildStore and stampGuardsOn", () => {
  it("omits unrecordedBuilds when absent and wraps it when present", async () => {
    const serve = vi.fn(<T>(fn: () => Promise<T>) => fn());
    const conn = asFixture<SqliteConnection>({ serve });
    const base = asFixture<BuildStore>({
      registerBuild: vi.fn(() => Promise.resolve({})),
      activateBuild: vi.fn(() => Promise.resolve({})),
      heartbeatBuild: vi.fn(() => Promise.resolve(1)),
      retireInstance: vi.fn(() => Promise.resolve()),
      liveBuilds: vi.fn(() => Promise.resolve([])),
      listBuilds: vi.fn(() => Promise.resolve([])),
      buildSequenceOf: vi.fn(() => Promise.resolve(1)),
      findSnapshot: vi.fn(() => Promise.resolve(undefined)),
      ensureSnapshot: vi.fn(() => Promise.resolve()),
      listSnapshots: vi.fn(() => Promise.resolve([])),
      stampExecution: vi.fn(() => Promise.resolve({ isStamped: true })),
      executionBuild: vi.fn(() => Promise.resolve(undefined)),
      strandedRoots: vi.fn(() => Promise.resolve({ items: [] })),
      restingCounts: vi.fn(() => Promise.resolve({})),
      sweepSnapshots: vi.fn(() => Promise.resolve(0)),
      forgetExecutionBuilds: vi.fn(() => Promise.resolve(0)),
    });

    const without = servedBuildStore(base, conn);
    expect("unrecordedBuilds" in without).toBe(false);

    const unrecordedBuilds = vi.fn(() => Promise.resolve({ items: [] }));
    const withUnrecorded = servedBuildStore({ ...base, unrecordedBuilds }, conn);
    expect(await withUnrecorded.unrecordedBuilds?.({ application: "a", limit: 10 })).toEqual({
      items: [],
    });
    expect(serve).toHaveBeenCalledTimes(1);
  });

  it("refuseErased checks the database erasure marks", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        CREATE TABLE agboss_tree_fences (
          tenant_id TEXT NOT NULL,
          root_execution_id TEXT NOT NULL,
          erased_at INTEGER,
          collected_at INTEGER,
          collecting_at INTEGER,
          PRIMARY KEY (tenant_id, root_execution_id)
        );
        INSERT INTO agboss_tree_fences VALUES ('acme', 'run-erased', 123, NULL, NULL);
      `);
      const guards = stampGuardsOn(db, { now: () => new Date(1000) });
      expect(() => {
        guards.refuseErased({ tenantId: "acme", rootExecutionId: "run-erased" }, "stampExecution");
      }).toThrow();
    } finally {
      db.close();
    }
  });
});

describe("queuedSnapshotsIn", () => {
  it("excludes erased roots, ended children, and returns empty for missing snapshotHash", () => {
    const db = new InMemoryDatabase();
    db.rootQueue.set(
      "t:open-ok",
      asFixture<QueuedRootExecution>({
        status: ExecutionRecordStatus.Queued,
        snapshotHash: "h-root",
      }),
    );
    db.rootQueue.set(
      "t:open-erased",
      asFixture<QueuedRootExecution>({
        status: ExecutionRecordStatus.Queued,
        erased: true,
        snapshotHash: "h-erased",
      }),
    );
    db.rootQueue.set(
      "t:open-none",
      asFixture<QueuedRootExecution>({ status: ExecutionRecordStatus.Queued }),
    );
    db.childQueue.set(
      "t:child-ok",
      asFixture<QueuedChildExecution>({
        status: ExecutionRecordStatus.Running,
        snapshotHash: "h-child",
      }),
    );
    db.childQueue.set(
      "t:child-none",
      asFixture<QueuedChildExecution>({ status: ExecutionRecordStatus.Queued }),
    );
    db.childQueue.set(
      "t:child-done",
      asFixture<QueuedChildExecution>({
        status: ExecutionRecordStatus.Answered,
        snapshotHash: "h-done",
      }),
    );

    expect(queuedSnapshotsIn(db)).toStrictEqual(["h-root", "h-child"]);
  });
});

describe("builds-forget and builds-stamp", () => {
  function setupDb() {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE terns (tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, PRIMARY KEY (tenant_id, run_id));
      CREATE TABLE agboss_execution_builds (
        tenant_id TEXT NOT NULL,
        root_execution_id TEXT NOT NULL,
        application_name TEXT NOT NULL,
        started_build_id TEXT NOT NULL,
        started_snapshot_hash TEXT NOT NULL,
        started_build_sequence INTEGER NOT NULL,
        latest_build_id TEXT NOT NULL,
        latest_snapshot_hash TEXT NOT NULL,
        latest_build_sequence INTEGER NOT NULL,
        unattested_reason TEXT,
        PRIMARY KEY (tenant_id, root_execution_id)
      );
    `);
    return db;
  }

  it("unrecordedBuilds uses empty-string keyset start, returns next from the last row on full page, and omits next on short page", async () => {
    const db = setupDb();
    try {
      const insert = db.prepare(
        "INSERT INTO agboss_execution_builds VALUES (?, ?, 'app', 'b', 'h', 1, 'b', 'h', 1, NULL)",
      );
      insert.run("", "0");
      insert.run("0", "0");
      insert.run("A", "1");
      insert.run("a", "r1");
      insert.run("a", "r2");

      const store = forgetting(db);
      const p1 = await store.unrecordedBuilds?.({ application: "app", limit: 3 });
      expect(p1).toStrictEqual({
        items: [
          { tenantId: "", rootExecutionId: "0" },
          { tenantId: "0", rootExecutionId: "0" },
          { tenantId: "A", rootExecutionId: "1" },
        ],
        next: JSON.stringify(["A", "1"]),
      });
      const p2 = await store.unrecordedBuilds?.({
        application: "app",
        limit: 3,
        after: p1?.next,
      });
      expect(p2).toStrictEqual({
        items: [
          { tenantId: "a", rootExecutionId: "r1" },
          { tenantId: "a", rootExecutionId: "r2" },
        ],
      });
    } finally {
      db.close();
    }
  });

  it("stampExecution succeeds with leaseToken when no fence guard is configured", async () => {
    const db = setupDb();
    try {
      const store = stamps(db, { refuseErased: () => undefined });
      const res = await store.stampExecution({
        tenantId: "acme",
        rootExecutionId: "run-1",
        application: "app",
        build: { buildId: "b-1", snapshotHash: "h-1", buildSequence: 1 },
        leaseToken: 5,
      });
      expect(res.isStamped).toBe(true);
    } finally {
      db.close();
    }
  });
});
