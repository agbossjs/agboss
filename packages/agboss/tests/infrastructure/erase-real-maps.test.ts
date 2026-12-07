/**
 * #1471 (D139) — the real data maps of the pause store and of the A2A stores executed on a SQLite file: what an owner's,
 * a thread's and a tenant's erasure reach. A notice goes with its pause, by (tenant_id, pause_id) — another tenant's pause
 * of the same id is not touched —, an A2A message with its task, a task by its context (the thread) and its id (the
 * tree's root); an owner's erasure never widens to another owner's rows through the thread; mesh requests are a tenant's only.
 */
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { erasedByMap } from "../../src/infrastructure/sqlite/sqlite-erase-by-map.js";
import {
  A2A_DIRECT_MESSAGE_DATA_MAP,
  A2A_TASK_DATA_MAP,
  MESH_REQUEST_DATA_MAP,
} from "../../src/infrastructure/service-data-maps.js";
import { PAUSED_EXECUTION_DATA_MAP } from "../../src/infrastructure/store-data-maps.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const owner = (ownerId: string): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId: "t",
  ownerId,
});
const thread = (threadId: string): ErasureScope => ({
  kind: ErasureKind.Thread,
  tenantId: "t",
  threadId,
});
const tenant: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "t" };

function file(): DatabaseSync {
  const { database: db } = connectionTo(temporarySqlitePath());
  db.exec(`
    INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id, thread_id) VALUES
      ('t', 'r1', 'u1', 'th1'), ('t', 'r2', 'u2', 'th2'), ('o', 'r1', 'u1', 'th1');
    INSERT INTO pauses (tenant_id, pause_id, step_key, root_execution_id, status, is_sent, pause) VALUES
      ('t', 'p1', 's1', 'r1', 'pending', 0, '{}'), ('t', 'p2', 's2', 'r2', 'pending', 0, '{}'),
      ('o', 'p1', 's1', 'r1', 'pending', 0, '{}');
  `);
  const notice = db.prepare(
    `INSERT INTO pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts, next_attempt_at, is_dead)
     VALUES (?, ?, ?, '[]', 0, 0, 'x', 0)`,
  );
  for (const [tenantId, pauseId, recipient] of [
    ["t", "p1", "channel:a"],
    ["t", "p1", "listener:b"],
    ["t", "p2", "channel:a"],
    ["o", "p1", "channel:a"],
  ] as const)
    notice.run(tenantId, pauseId, recipient);
  const task = db.prepare(
    `INSERT INTO a2a_tasks (endpoint, tenant_id, task_id, owner_id, context_id, skill, state, status, version, accepted_at, status_at)
     VALUES ('e', ?, ?, ?, ?, 's', 'working', '{}', 1, 'x', 'x')`,
  );
  for (const row of [
    ["t", "k1", "u1", "th1"],
    ["t", "k2", "u2", "th1"],
    ["t", "k3", "u2", "th3"],
    ["t", "r1", "u9", "x"],
    ["t", "k6", "", "th1"],
    ["t", "k7", "", "th3"],
    ["o", "k1", "u1", "th1"],
  ] as const)
    task.run(...row);
  const message = db.prepare(
    `INSERT INTO a2a_messages (endpoint, tenant_id, owner_id, message_id, request_hash, task_id, saved_at)
     VALUES ('e', ?, ?, ?, 'h', ?, 'x')`,
  );
  for (const row of [
    ["t", "u1", "m1", "k1"],
    ["t", "u2", "m2", "k2"],
    ["t", "u2", "m3", "k3"],
    ["t", "u9", "m4", "r1"],
    ["o", "u1", "m5", "k1"],
  ] as const)
    message.run(...row);
  const direct = db.prepare(
    `INSERT INTO a2a_direct_messages (endpoint, tenant_id, owner_id, message_id, request_hash, skill, context_id, state, attempt_id,
       calls_model, created_at, started_at, expires_at) VALUES ('e', ?, ?, ?, 'h', 's', ?, 'done', 'a', 0, 'x', 'x', 'x')`,
  );
  for (const row of [
    ["t", "u1", "d1", "c"],
    ["t", "u2", "d2", "th1"],
    ["t", "u2", "d3", "th3"],
    ["t", "", "d5", "th1"],
    ["o", "u1", "d4", "th1"],
  ] as const)
    direct.run(...row);
  db.exec(`INSERT INTO mesh_requests (tenant_id, peer, idempotency_key, tool, request_hash, attempt_id, created_at, expires_at, locked_until)
     VALUES ('t', 'p', 'k', 't', 'h', 'a', 'x', 'x', 'x'), ('o', 'p', 'k', 't', 'h', 'a', 'x', 'x', 'x')`);
  return db;
}

const column = (db: DatabaseSync, sql: string): string[] =>
  db
    .prepare(sql)
    .all()
    .map((row) => Object.values(row).join("/"));

describe("#1471 D139: the pause store's data map", () => {
  it("an owner's erasure takes the notices of its pauses by (tenant, pause) and no other tenant's of the same pause id", () => {
    const db = file();
    const report = erasedByMap(db, PAUSED_EXECUTION_DATA_MAP, owner("u1"));
    expect(report.erased).toMatchObject({ pauses: 1, pause_notices: 2 });
    expect(report.notSelected).not.toContain("pause_notices");
    expect(
      column(db, "SELECT tenant_id, pause_id, recipient FROM pause_notices ORDER BY rowid"),
    ).toEqual(["t/p2/channel:a", "o/p1/channel:a"]);
    expect(column(db, "SELECT tenant_id, pause_id FROM pauses ORDER BY seq")).toEqual([
      "t/p2",
      "o/p1",
    ]);
  });

  it("a thread's erasure does the same through the trees of its thread", () => {
    const db = file();
    expect(erasedByMap(db, PAUSED_EXECUTION_DATA_MAP, thread("th1")).erased).toMatchObject({
      pauses: 1,
      pause_notices: 2,
    });
    expect(column(db, "SELECT tenant_id, pause_id FROM pause_notices ORDER BY rowid")).toEqual([
      "t/p2",
      "o/p1",
    ]);
  });

  it("a tenant's erasure takes every notice of the tenant", () => {
    const db = file();
    expect(erasedByMap(db, PAUSED_EXECUTION_DATA_MAP, tenant).erased).toMatchObject({
      pause_notices: 3,
    });
    expect(column(db, "SELECT tenant_id FROM pause_notices")).toEqual(["o"]);
  });
});

describe("#1471 D139: the A2A stores' data maps", () => {
  it("an owner's erasure takes its tasks and those of its trees, their messages, its direct messages; never another owner's of its thread", () => {
    const db = file();
    const report = erasedByMap(db, A2A_TASK_DATA_MAP, owner("u1"));
    expect(report.erased).toEqual({ a2a_messages: 2, a2a_tasks: 3 });
    expect(column(db, "SELECT tenant_id, task_id FROM a2a_tasks ORDER BY rowid")).toEqual([
      "t/k2",
      "t/k3",
      "t/k7",
      "o/k1",
    ]);
    expect(column(db, "SELECT message_id FROM a2a_messages ORDER BY rowid")).toEqual([
      "m2",
      "m3",
      "m5",
    ]);
    // a direct message of no owner in the owner's own thread goes too; another owner's in it stays
    expect(erasedByMap(db, A2A_DIRECT_MESSAGE_DATA_MAP, owner("u1")).erased).toEqual({
      a2a_direct_messages: 2,
    });
    expect(column(db, "SELECT message_id FROM a2a_direct_messages ORDER BY rowid")).toEqual([
      "d2",
      "d3",
      "d4",
    ]);
  });

  it("a thread's erasure takes the tasks of its context and of its trees, and the messages of those tasks, whoever owns them", () => {
    const db = file();
    const report = erasedByMap(db, A2A_TASK_DATA_MAP, thread("th1"));
    expect(report.erased).toEqual({ a2a_messages: 3, a2a_tasks: 4 });
    expect(column(db, "SELECT tenant_id, task_id FROM a2a_tasks ORDER BY rowid")).toEqual([
      "t/k3",
      "t/k7",
      "o/k1",
    ]);
    expect(column(db, "SELECT tenant_id, message_id FROM a2a_messages ORDER BY rowid")).toEqual([
      "t/m3",
      "o/m5",
    ]);
    expect(erasedByMap(db, A2A_DIRECT_MESSAGE_DATA_MAP, thread("th1")).erased).toEqual({
      a2a_direct_messages: 2,
    });
    expect(column(db, "SELECT message_id FROM a2a_direct_messages ORDER BY rowid")).toEqual([
      "d1",
      "d3",
      "d4",
    ]);
  });

  it("a tenant's erasure takes all of the tenant's", () => {
    const db = file();
    expect(erasedByMap(db, A2A_TASK_DATA_MAP, tenant).erased).toEqual({
      a2a_messages: 4,
      a2a_tasks: 6,
    });
    expect(column(db, "SELECT tenant_id FROM a2a_messages")).toEqual(["o"]);
  });

  it("mesh requests are a tenant's only: an owner's and a thread's erasure name them unselected", () => {
    const db = file();
    for (const scope of [owner("u1"), thread("th1")])
      expect(erasedByMap(db, MESH_REQUEST_DATA_MAP, scope)).toEqual({
        erased: {},
        tombstoned: {},
        cleared: {},
        notSelected: ["mesh_requests"],
      });
    expect(erasedByMap(db, MESH_REQUEST_DATA_MAP, tenant).erased).toEqual({ mesh_requests: 1 });
    expect(column(db, "SELECT tenant_id FROM mesh_requests")).toEqual(["o"]);
  });
});
