/** #1356, #1616, #1689, #1843, #1892: unit tests killing remaining survivors in `sqlite-calls`. */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { ChildPlacement } from "../../../src/flow/child-placement.js";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { EffectUndoState } from "../../../src/infrastructure/effect-undo.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import { QueueBalancingStrategy } from "../../../src/models/policies/rate-limit-policy.js";
import type { QueueClaimFairness } from "../../../src/infrastructure/tenant-fairness.js";
import {
  ensureBaselineSchema,
  hasWholeBaseline,
} from "../../../src/infrastructure/sqlite/sqlite-baseline-schema.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { openPageOf } from "../../../src/infrastructure/sqlite/sqlite-child-queue-open.js";
import { childOf } from "../../../src/infrastructure/sqlite/sqlite-child-queue-rows.js";
import { savedChildOf } from "../../../src/infrastructure/sqlite/sqlite-child-queue-save.js";
import {
  isolatedClaimOf,
  queuedIsolatedOf,
} from "../../../src/infrastructure/sqlite/sqlite-isolated-claim.js";
import {
  listedRecordOf,
  recordTextOf,
} from "../../../src/infrastructure/sqlite/sqlite-outbound-call-schema.js";
import { pendingInFile } from "../../../src/infrastructure/sqlite/sqlite-outbound-call-settle.js";
import { changedFor } from "../../../src/infrastructure/sqlite/sqlite-outbound-call-write.js";
import { migrateTurnDatabase } from "../../../src/turns/index.js";
import { effectKeyForTesting } from "../../../src/testing/contracts/effect-key.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const NOW = new Date("2026-01-05T10:00:00.000Z");
const CLOCK = { now: () => NOW };
const APP = applicationContextOf({
  name: "test",
  version: "1.0.0",
  instanceId: "inst-1",
  startedAt: NOW,
});

const childRow = (
  tenantId: string,
  executionId: string,
  overrides: Record<string, unknown> = {},
) => ({
  tenantId,
  executionId,
  rootExecutionId: `root-${executionId}`,
  parentExecutionId: `root-${executionId}`,
  rootWorkflow: "wf",
  workflow: "child-wf",
  depth: 1,
  status: ExecutionRecordStatus.Queued,
  run: "{}",
  queuedAt: NOW,
  ...overrides,
});

describe("#1689: sqlite-baseline-schema hasWholeBaseline and ADDED_COLUMNS definitions", () => {
  it("reports false when empty, when missing a table, or when missing an added column, and preserves exact column definitions", () => {
    const empty = new DatabaseSync(":memory:");
    expect(hasWholeBaseline(empty)).toBe(false);
    empty.close();

    // Missing all tables except one
    const partial = new DatabaseSync(":memory:");
    partial.exec("CREATE TABLE execution_leases (tenant_id TEXT)");
    expect(hasWholeBaseline(partial)).toBe(false);
    partial.close();

    // Full baseline minus one table (not referenced by ADDED_COLUMNS)
    const missingTable = new DatabaseSync(":memory:");
    ensureBaselineSchema(missingTable);
    missingTable.exec("DROP TABLE a2a_direct_messages");
    expect(hasWholeBaseline(missingTable)).toBe(false);
    missingTable.close();

    // Full baseline minus one added column
    const full = new DatabaseSync(":memory:");
    ensureBaselineSchema(full);
    expect(hasWholeBaseline(full)).toBe(true);
    full.exec("ALTER TABLE agboss_tree_fences DROP COLUMN undos");
    expect(hasWholeBaseline(full)).toBe(false);
    full.close();

    // Pre-migration tables missing the added columns: ensureBaselineSchema adds them with exact types/defaults
    const old = new DatabaseSync(":memory:");
    ensureBaselineSchema(old);
    old.exec("DROP INDEX IF EXISTS agboss_tree_fences_lease_ended");
    old.exec("DROP INDEX IF EXISTS agboss_tree_fences_forked_from");
    old.exec("DROP INDEX IF EXISTS execution_ids_fence_marks");
    old.exec("DROP INDEX IF EXISTS child_execution_queue_waiting");
    old.exec("DROP INDEX IF EXISTS root_execution_queue_waiting");
    old.exec("DROP INDEX IF EXISTS agboss_tree_fences_hold_action");
    for (const [table, colName] of [
      ["agboss_tree_fences", "undos"],
      ["agboss_tree_fences", "is_held_stop"],
      ["agboss_tree_fences", "hold_action_at"],
      ["child_execution_queue", "tenant_weight"],
      ["child_execution_queue", "is_waiting"],
      ["child_execution_queue", "waiting_token"],
      ["child_execution_queue", "fair_charge"],
      ["root_execution_queue", "is_waiting"],
      ["root_execution_queue", "waiting_token"],
      ["root_execution_queue", "fair_charge"],
      ["outbound_calls", "undo_state"],
      ["outbound_calls", "undo_begun_by"],
      ["outbound_calls", "relied_by"],
      ["fenced_effect_business_results", "undo_state"],
      ["fenced_effect_business_results", "undo_begun_by"],
      ["fenced_effect_business_results", "relied_by"],
    ] as const) {
      old.exec(`ALTER TABLE ${table} DROP COLUMN ${colName}`);
    }
    ensureBaselineSchema(old);

    const col = (table: string, name: string) =>
      (
        old.prepare(`PRAGMA table_info(${table})`).all() as {
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
        }[]
      ).find((c) => c.name === name);

    expect(col("agboss_tree_fences", "undos")).toMatchObject({ type: "TEXT" });
    expect(col("agboss_tree_fences", "is_held_stop")).toMatchObject({
      type: "INTEGER",
      notnull: 1,
      dflt_value: "0",
    });
    expect(col("agboss_tree_fences", "hold_action_at")).toMatchObject({ type: "INTEGER" });
    expect(col("child_execution_queue", "tenant_weight")).toMatchObject({ type: "INTEGER" });
    expect(col("child_execution_queue", "is_waiting")).toMatchObject({ type: "INTEGER" });
    expect(col("child_execution_queue", "waiting_token")).toMatchObject({ type: "INTEGER" });
    expect(col("child_execution_queue", "fair_charge")).toMatchObject({ type: "INTEGER" });
    expect(col("root_execution_queue", "is_waiting")).toMatchObject({ type: "INTEGER" });
    expect(col("root_execution_queue", "waiting_token")).toMatchObject({ type: "INTEGER" });
    expect(col("root_execution_queue", "fair_charge")).toMatchObject({ type: "INTEGER" });
    expect(col("outbound_calls", "undo_state")).toMatchObject({ type: "TEXT" });
    expect(col("outbound_calls", "undo_begun_by")).toMatchObject({ type: "TEXT" });
    expect(col("outbound_calls", "relied_by")).toMatchObject({ type: "TEXT" });
    expect(col("fenced_effect_business_results", "undo_state")).toMatchObject({ type: "TEXT" });
    expect(col("fenced_effect_business_results", "undo_begun_by")).toMatchObject({ type: "TEXT" });
    expect(col("fenced_effect_business_results", "relied_by")).toMatchObject({ type: "TEXT" });
    old.close();
  });
});

describe("#1616, #1892: sqlite-child-execution-queue statics, fairness, demand and open pagination", () => {
  const fairness = (maxPerTenant = 1): QueueClaimFairness => ({
    strategy: QueueBalancingStrategy.TenantWeighted,
    maxConcurrentPerTenant: maxPerTenant,
  });

  it("declares claimsFairly and store descriptor, and exercises active/fair/waiting/demand methods", async () => {
    expect(SqliteChildExecutionQueueRepository.claimsFairly).toBe(true);
    expect(SqliteChildExecutionQueueRepository.store).toEqual({ backend: "sqlite" });

    const conn = connectionTo(temporarySqlitePath());
    migrateTurnDatabase(conn.database);
    const repo = new SqliteChildExecutionQueueRepository(conn, CLOCK as never, APP);
    await repo.saveIfAbsent(childRow("t-a", "c-1", { placement: ChildPlacement.IsolatedWorker }));
    await repo.saveIfAbsent(childRow("t-a", "c-2", { placement: ChildPlacement.IsolatedWorker }));

    expect(await repo.countActiveTenants()).toBe(1);
    expect(await repo.activeCountsByTenant()).toEqual(new Map());
    expect(await repo.listActiveTenants({ limit: 10 })).toMatchObject({ items: ["t-a"] });
    expect(await repo.hasQueuedUnderCap(fairness(1))).toBe(true);
    expect(await repo.countDemand()).toMatchObject({ queued: 2, unleasedRunning: 0 });
    expect((await repo.listDemandByRoot({}, { limit: 10 })).items).toHaveLength(2);

    // queuedIsolatedOf and isolatedClaimOf with fairness
    const iso = queuedIsolatedOf(conn.database, 10, {
      fairness: fairness(1),
      at: NOW.getTime(),
    });
    expect(iso.length).toBeGreaterThanOrEqual(1);
    const claimed = isolatedClaimOf(conn, {
      tenantId: "t-a",
      executionId: "c-1",
      instanceId: "inst-1",
      at: NOW.getTime(),
      fairness: fairness(1),
    });
    expect(claimed?.fairCharge).toBeTypeOf("number");
    expect(
      queuedIsolatedOf(conn.database, 10, { fairness: fairness(1), at: NOW.getTime() }),
    ).toEqual([]);
    expect(
      queuedIsolatedOf(conn.database, 10, { at: NOW.getTime() }).map((c) => c.executionId),
    ).toEqual(["c-2"]);
    // second isolated claim blocked by maxPerTenant: 1
    expect(
      isolatedClaimOf(conn, {
        tenantId: "t-a",
        executionId: "c-2",
        instanceId: "inst-1",
        at: NOW.getTime(),
        fairness: fairness(1),
      }),
    ).toBeUndefined();
    expect(await repo.hasQueuedUnderCap(fairness(1))).toBe(false);
    expect(await repo.activeCountsByTenant()).toEqual(new Map([["t-a", 1]]));
    expect((await repo.listActiveTenants({ limit: 10 })).items).toEqual(["t-a"]);

    // markWaitingForChildren and childOf shareOf
    expect(await repo.markWaitingForChildren("t-a", "c-1", true, 3)).toBe(true);
    const found = await repo.findByTenantIdAndExecutionId("t-a", "c-1");
    expect(found?.isWaiting).toBe(true);
    expect(found?.waitingToken).toBe(3);
    const raw = conn.database
      .prepare(
        "SELECT * FROM child_execution_queue WHERE tenant_id = 't-a' AND execution_id = 'c-1'",
      )
      .get();
    expect(childOf({ ...(raw as object), is_waiting: 0, tenant_weight: 4 })).toMatchObject({
      tenantWeight: 4,
      isWaiting: undefined,
    });

    // requeue running child with claimedAt returns fair charge via givenBack
    const virtualTimeOf = () =>
      (
        conn.database
          .prepare("SELECT virtual_time FROM tenant_queue_state WHERE tenant_id = 't-a'")
          .get() as { virtual_time: number }
      ).virtual_time;
    const beforeCharge = virtualTimeOf();
    const charge = Number(claimed?.fairCharge);
    expect(charge).toBeGreaterThan(0);
    expect(
      savedChildOf(
        conn.database,
        childRow("t-a", "c-1", { status: ExecutionRecordStatus.Running, claimedAt: NOW }),
      ),
    ).toBe(true);
    expect(virtualTimeOf()).toBe(beforeCharge - charge);

    // openPageOf edge cases: default after = "", last item cursor uses at(-1), limit 0 emits no cursor
    await repo.saveIfAbsent(childRow("0-first", "e-0"));
    await repo.saveIfAbsent(childRow("b-mid", "e-1"));
    await repo.saveIfAbsent(childRow("c-third", "e-2"));
    await repo.saveIfAbsent(childRow("d-fourth", "e-3"));
    const firstPage = openPageOf(conn.database, 3);
    expect(firstPage.items[0]?.tenantId).toBe("0-first");
    expect(firstPage.nextCursor).toBe("c-third\u0000e-2");
    expect(openPageOf(conn.database, 0)).toEqual({ items: [] });
    conn.onDestroy();
  });
});

describe("#1843: sqlite-outbound-call schema and write edge cases", () => {
  it("recordTextOf strips undoState, undoBegunBy and reliedBy columns", () => {
    const text = recordTextOf({
      name: "charge",
      status: "completed",
      undoState: EffectUndoState.Begun,
      undoBegunBy: "u-1",
      reliedBy: { executions: [] },
    } as never);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect("undoState" in parsed).toBe(false);
    expect("undoBegunBy" in parsed).toBe(false);
    expect("reliedBy" in parsed).toBe(false);
    expect(parsed.name).toBe("charge");
  });

  it("listedRecordOf masks unreadable rows with <unreadable>, rethrows unrelated errors, and names 'outbound call' when metadata is invalid", () => {
    expect(
      listedRecordOf({
        tenant_id: "t",
        root_execution_id: "r",
        name: "charge",
        status: "failed",
        record: "{not-json",
      }),
    ).toMatchObject({
      tenantId: "t",
      rootExecutionId: "r",
      executionId: "r",
      name: "charge",
      status: "failed",
      unreadable: true,
      workflow: "<unreadable>",
      target: "<unreadable>",
      operation: "<unreadable>",
      idempotencyKey: "<unreadable>",
      request: "<unreadable>",
      attempt: 0,
      attemptOwner: "<unreadable>",
      token: 0,
      leaseExecutionId: "",
      step: { nodeId: "<unreadable>", visitNumber: 0 },
      recordedAt: new Date(0).toISOString(),
    });

    expect(() =>
      listedRecordOf({
        tenant_id: 123,
        root_execution_id: "r",
        name: "charge",
        status: "failed",
        record: "{not-json",
      }),
    ).toThrow("outbound call");

    const boom = new Error("non-unreadable");
    const badRow = {
      get record(): string {
        throw boom;
      },
    };
    expect(() => listedRecordOf(badRow)).toThrow(boom);
  });

  it("pendingInFile counts only non-erased pending calls started before cutoff and returns the oldest", () => {
    const conn = connectionTo(temporarySqlitePath());
    const insert = conn.database.prepare(
      `INSERT INTO outbound_calls
       (scope_key, idempotency_key, name, tenant_id, root_execution_id, status, record, erased)
       VALUES (?, ?, 'charge', 't', ?, ?, ?, ?)`,
    );
    const rec = (id: string, status: string, recordedAt: string) =>
      JSON.stringify({
        tenantId: "t",
        rootExecutionId: id,
        executionId: id,
        workflow: "wf",
        target: "stripe",
        operation: "charge",
        name: "charge",
        idempotencyKey: `${id}:pay:1:charge`,
        request: "{}",
        status,
        attempt: 1,
        attemptOwner: "o",
        token: 1,
        leaseExecutionId: id,
        step: { nodeId: "pay", visitNumber: 1 },
        recordedAt,
      });

    insert.run(
      "t:r-old",
      "k-old",
      "r-old",
      "pending",
      rec("r-old", "pending", "2026-01-01T00:00:00.000Z"),
      0,
    );
    insert.run(
      "t:r-new",
      "k-new",
      "r-new",
      "pending",
      rec("r-new", "pending", "2026-01-01T02:00:00.000Z"),
      0,
    );
    insert.run(
      "t:r-done",
      "k-done",
      "r-done",
      "completed",
      rec("r-done", "completed", "2025-12-31T00:00:00.000Z"),
      0,
    );
    insert.run(
      "t:r-erased",
      "k-erased",
      "r-erased",
      "pending",
      rec("r-erased", "pending", "2025-12-30T00:00:00.000Z"),
      1,
    );

    const stale = pendingInFile(conn.database, new Date("2026-01-01T01:00:00.000Z"));
    expect(stale.count).toBe(1);
    expect(stale.oldest?.rootExecutionId).toBe("r-old");
    conn.onDestroy();
  });

  it("changedFor returns false when the call row is missing", () => {
    const conn = connectionTo(temporarySqlitePath());
    const key = effectKeyForTesting({
      scopeKey: "t:r",
      tenantId: "t",
      leaseExecutionId: "r",
      rootExecutionId: "r",
      token: 1,
      idempotencyKey: "r:s:1",
      name: "charge",
    });
    const change = vi.fn((r: unknown) => r as never);
    expect(changedFor(conn.database, key, "r", { change, isSend: false })).toBe(false);
    expect(change).not.toHaveBeenCalled();
    conn.onDestroy();
  });
});
