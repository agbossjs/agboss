/**
 * #1471 (ADR-0037) — the executor of a data map on a SQLite file, on a map of its own: which rows each key of a
 * scope reaches, what each action does to them, what the report says. The tables are the test's; the names of the
 * two collections that hang on a parent and of the two tenant-wide ones are the framework's.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  DataKey,
  DataKind,
  ErasureAction,
  type DataMap,
  type DataMapCollection,
} from "../../src/infrastructure/data-map.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { A2A_TASK_DATA_MAP } from "../../src/infrastructure/service-data-maps.js";
import { erasedByMap } from "../../src/infrastructure/sqlite/sqlite-erase-by-map.js";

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

const collection = (
  erasure: ErasureAction,
  keys: DataMapCollection["keys"],
  columns: DataMapCollection["columns"],
): DataMapCollection => ({ erasure, keys, columns });

const CHILD = collection(ErasureAction.Delete, {}, { seq: DataKind.None, who: DataKind.Identity });

const MAP: DataMap = {
  collections: {
    // every key: reached by the scope's own key, its trees' roots and executions
    things: collection(
      ErasureAction.Delete,
      {
        [DataKey.Tenant]: "tenant_id",
        [DataKey.Owner]: "owner_id",
        [DataKey.Thread]: "thread_id",
        [DataKey.Root]: "root_id",
        [DataKey.Execution]: "exec_id",
      },
      {
        tenant_id: DataKind.None,
        owner_id: DataKind.None,
        thread_id: DataKind.None,
        root_id: DataKind.None,
        exec_id: DataKind.None,
      },
    ),
    // a thread and no owner: an owner's records name the threads it reaches
    events: collection(
      ErasureAction.Delete,
      { [DataKey.Tenant]: "tenant_id", [DataKey.Thread]: "thread_id" },
      { tenant_id: DataKind.None, thread_id: DataKind.None },
    ),
    notes: collection(
      ErasureAction.ClearField,
      { [DataKey.Tenant]: "tenant_id", [DataKey.Owner]: "owner_id" },
      {
        tenant_id: DataKind.None,
        owner_id: DataKind.None,
        a: DataKind.Payload,
        b: DataKind.Payload,
        keepme: DataKind.None,
      },
    ),
    tombs: collection(
      ErasureAction.PayloadTombstone,
      { [DataKey.Tenant]: "tenant_id", [DataKey.Root]: "root_id" },
      {
        tenant_id: DataKind.None,
        root_id: DataKind.None,
        payload: DataKind.Payload,
        erased: DataKind.None,
      },
    ),
    fenced_effect_results: collection(
      ErasureAction.PayloadTombstone,
      { [DataKey.Tenant]: "tenant_id", [DataKey.Root]: "root_id" },
      {
        tenant_id: DataKind.None,
        root_id: DataKind.None,
        result: DataKind.Payload,
        erased: DataKind.None,
      },
    ),
    kept: collection(
      ErasureAction.Keep,
      { [DataKey.Tenant]: "tenant_id", [DataKey.Owner]: "owner_id" },
      { tenant_id: DataKind.None, owner_id: DataKind.None, secret: DataKind.Payload },
    ),
    // reached by the tenant alone: an owner's erasure cannot select it
    tenant_only: collection(
      ErasureAction.Delete,
      { [DataKey.Tenant]: "tenant_id" },
      { tenant_id: DataKind.None },
    ),
    // owner and thread but no tenant: no tenant, no selection, and no read of its threads either
    loose: collection(
      ErasureAction.Delete,
      { [DataKey.Owner]: "owner_id", [DataKey.Thread]: "thread_id" },
      { owner_id: DataKind.None, thread_id: DataKind.None },
    ),
    // no key at all: never selected
    keyless: collection(ErasureAction.Delete, {}, { x: DataKind.None }),
    agboss_actor_index: collection(
      ErasureAction.Delete,
      { [DataKey.Tenant]: "tenant_id" },
      { tenant_id: DataKind.None },
    ),
    agboss_actor_rewrites: collection(
      ErasureAction.Delete,
      { [DataKey.Tenant]: "tenant_id" },
      { tenant_id: DataKind.None },
    ),
    pauses: collection(
      ErasureAction.Delete,
      { [DataKey.Tenant]: "tenant_id", [DataKey.Owner]: "owner_id" },
      { seq: DataKind.None, tenant_id: DataKind.None, owner_id: DataKind.None },
    ),
    pause_assignees: collection(
      ErasureAction.Delete,
      {},
      { seq: DataKind.None, who: DataKind.Identity },
    ),
    terns: collection(
      ErasureAction.Delete,
      { [DataKey.Tenant]: "tenant_id", [DataKey.Thread]: "thread_id" },
      { id: DataKind.None, tenant_id: DataKind.None, thread_id: DataKind.None },
    ),
  },
};

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE agboss_tree_fences (tenant_id TEXT, root_execution_id TEXT, owner_id TEXT, thread_id TEXT);
    CREATE TABLE execution_ids (execution_id TEXT, tenant_id TEXT, root_execution_id TEXT);
    CREATE TABLE things (tenant_id TEXT, owner_id TEXT, thread_id TEXT, root_id TEXT, exec_id TEXT, tag TEXT);
    CREATE TABLE events (tenant_id TEXT, thread_id TEXT, tag TEXT);
    CREATE TABLE notes (tenant_id TEXT, owner_id TEXT, a TEXT, b TEXT, keepme TEXT);
    CREATE TABLE tombs (tenant_id TEXT, root_id TEXT, payload TEXT, erased INTEGER DEFAULT 0);
    CREATE TABLE fenced_effect_results (tenant_id TEXT, root_id TEXT, result TEXT, erased INTEGER DEFAULT 0);
    CREATE TABLE kept (tenant_id TEXT, owner_id TEXT, secret TEXT);
    CREATE TABLE tenant_only (tenant_id TEXT);
    CREATE TABLE loose (owner_id TEXT, thread_id TEXT);
    CREATE TABLE keyless (x TEXT);
    CREATE TABLE agboss_actor_index (tenant_id TEXT);
    CREATE TABLE agboss_actor_rewrites (tenant_id TEXT);
    CREATE TABLE pauses (seq INTEGER, tenant_id TEXT, owner_id TEXT);
    CREATE TABLE pause_assignees (seq INTEGER, who TEXT);
    CREATE TABLE terns (id INTEGER, tenant_id TEXT, thread_id TEXT);
    INSERT INTO agboss_tree_fences VALUES ('t', 'r1', 'u1', 'th1'), ('t', 'r2', 'u2', 'th2'), ('t', 'r3', 'u1', NULL), ('o', 'r1', 'u1', 'th1');
    INSERT INTO execution_ids VALUES ('e1', 't', 'r1'), ('r1', 't', 'r1'), ('e2', 't', 'r2'), ('e9', 'o', 'r1');
    INSERT INTO things VALUES
      ('t', 'u1', NULL, NULL, NULL, 'own'),
      ('t', 'u2', NULL, 'r1', NULL, 'root'),
      ('t', 'u2', NULL, NULL, 'e1', 'exec'),
      ('t', 'u2', 'th1', NULL, NULL, 'thread-th1'),
      ('t', 'u1', 'th5', NULL, NULL, 'owned-th5'),
      ('t', 'u1', 'th1', NULL, NULL, 'owned-th1'),
      ('t', '', 'th5', NULL, NULL, 'empty-owner-th5'),
      ('t', NULL, 'th1', NULL, NULL, 'null-owner-th1'),
      ('t', 'u2', 'th5', NULL, NULL, 'foreign-owner-th5'),
      ('t', '', 'th2', NULL, NULL, 'empty-owner-th2'),
      ('t', 'u3', 'thX', 'r9', 'e9', 'other'),
      ('o', 'u1', NULL, 'r1', 'e9', 'other-tenant');
    INSERT INTO events VALUES ('t', 'th1', 'th1'), ('t', 'th5', 'th5'), ('t', 'th2', 'th2'), ('t', 'null', 'null'), ('o', 'th5', 'o-th5');
    INSERT INTO notes VALUES ('t', 'u1', 'x', 'y', 'k'), ('t', 'u2', 'x', 'y', 'k'), ('o', 'u1', 'x', 'y', 'k');
    INSERT INTO tombs VALUES ('t', 'r1', 'p', 0), ('t', 'r2', 'p', 0), ('o', 'r1', 'p', 0);
    INSERT INTO fenced_effect_results VALUES ('t', 'r1', 'p', 0), ('t', 'r2', 'p', 0);
    INSERT INTO kept VALUES ('t', 'u1', 'secret');
    INSERT INTO tenant_only VALUES ('t'), ('o');
    INSERT INTO loose VALUES ('u1', 'th5');
    INSERT INTO keyless VALUES ('x');
    INSERT INTO agboss_actor_index VALUES ('t'), ('o');
    INSERT INTO agboss_actor_rewrites VALUES ('t'), ('o');
    INSERT INTO pauses VALUES (1, 't', 'u1'), (2, 't', 'u2'), (3, 'o', 'u1');
    INSERT INTO pause_assignees VALUES (1, 'a'), (1, 'b'), (2, 'c'), (3, 'd');
    INSERT INTO terns VALUES (1, 't', 'th1'), (2, 't', 'th2'), (3, 'o', 'th1');
  `);
  return db;
}

const tags = (db: DatabaseSync, table: string, column = "tag"): string[] =>
  db
    .prepare(`SELECT ${column} AS v FROM ${table} ORDER BY rowid`)
    .all()
    .map((row) => String(row.v));

describe("#1471: a data map executed on a SQLite file", () => {
  it("an owner's scope: its rows, its trees' rows and the threads its records own; the others kept", () => {
    const db = database();
    const report = erasedByMap(db, MAP, owner("u1"));
    expect(report).toEqual({
      erased: { things: 7, events: 2, pauses: 1, pause_assignees: 2, terns: 1 },
      tombstoned: { tombs: 1, fenced_effect_results: 1 },
      cleared: { notes: 1 },
      notSelected: ["tenant_only", "loose", "keyless"],
    });
    expect(tags(db, "things")).toEqual([
      "thread-th1",
      "foreign-owner-th5",
      "empty-owner-th2",
      "other",
      "other-tenant",
    ]);
    expect(tags(db, "events")).toEqual(["th2", "null", "o-th5"]);
    expect(tags(db, "pauses", "seq")).toEqual(["2", "3"]);
    expect(tags(db, "pause_assignees", "who")).toEqual(["c", "d"]);
    expect(tags(db, "tenant_only", "tenant_id")).toEqual(["t", "o"]);
    expect(tags(db, "agboss_actor_index", "tenant_id")).toEqual(["t", "o"]);
    expect(tags(db, "agboss_actor_rewrites", "tenant_id")).toEqual(["t", "o"]);
    expect(tags(db, "kept", "secret")).toEqual(["secret"]);
    expect(tags(db, "keyless", "x")).toEqual(["x"]);
  });

  it("clears every free-text column of the rows it reaches and no other column, tombstones its own way", () => {
    const db = database();
    erasedByMap(db, MAP, owner("u1"));
    expect(db.prepare("SELECT tenant_id, owner_id, a, b, keepme FROM notes").all()).toEqual([
      { tenant_id: "t", owner_id: "u1", a: null, b: null, keepme: "k" },
      { tenant_id: "t", owner_id: "u2", a: "x", b: "y", keepme: "k" },
      { tenant_id: "o", owner_id: "u1", a: "x", b: "y", keepme: "k" },
    ]);
    expect(db.prepare("SELECT root_id, payload, erased FROM tombs").all()).toEqual([
      { root_id: "r1", payload: "p", erased: 1 },
      { root_id: "r2", payload: "p", erased: 0 },
      { root_id: "r1", payload: "p", erased: 0 },
    ]);
    expect(db.prepare("SELECT root_id, result, erased FROM fenced_effect_results").all()).toEqual([
      { root_id: "r1", result: null, erased: 1 },
      { root_id: "r2", result: "p", erased: 0 },
    ]);
  });

  it("a thread's scope: its rows, its trees' rows, nothing by owner", () => {
    const db = database();
    const report = erasedByMap(db, MAP, thread("th1"));
    expect(report.erased).toEqual({ things: 5, events: 1, terns: 1 });
    expect(report.notSelected).toEqual([
      "pause_assignees",
      "notes",
      "tenant_only",
      "loose",
      "keyless",
      "pauses",
    ]);
    expect(tags(db, "things")).toEqual([
      "own",
      "owned-th5",
      "empty-owner-th5",
      "foreign-owner-th5",
      "empty-owner-th2",
      "other",
      "other-tenant",
    ]);
    expect(tags(db, "events")).toEqual(["th5", "th2", "null", "o-th5"]);
    expect(tags(db, "terns", "id")).toEqual(["2", "3"]);
  });

  it("a tenant's scope takes every row of the tenant, the tenant-wide ones too, and no other tenant's", () => {
    const db = database();
    const report = erasedByMap(db, MAP, tenant);
    expect(report.erased).toEqual({
      things: 11,
      events: 4,
      tenant_only: 1,
      agboss_actor_index: 1,
      agboss_actor_rewrites: 1,
      pauses: 2,
      pause_assignees: 3,
      terns: 2,
    });
    expect(report.tombstoned).toEqual({ tombs: 2, fenced_effect_results: 2 });
    expect(report.cleared).toEqual({ notes: 2 });
    expect(report.notSelected).toEqual(["loose", "keyless"]);
    expect(tags(db, "things")).toEqual(["other-tenant"]);
  });

  it("takes the trees, executions and threads a caller lists where the file has no fence rows of its own", () => {
    const db = database();
    db.exec("DELETE FROM agboss_tree_fences; DELETE FROM execution_ids");
    const lists = { roots: ["r1"], threads: ["th1", "th5"], executions: ["e1", "r1"] };
    expect(erasedByMap(db, MAP, thread("th1"), lists).erased).toMatchObject({
      things: 5,
      events: 1,
    });
    const again = database();
    again.exec("DELETE FROM agboss_tree_fences; DELETE FROM execution_ids");
    expect(erasedByMap(again, MAP, owner("u1"), lists).erased).toMatchObject({
      things: 7,
      events: 2,
    });
    expect(tags(again, "events")).toEqual(["th2", "null", "o-th5"]);
  });

  it("an owner's erasure that owns no thread selects no thread of events", () => {
    const db = database();
    expect(erasedByMap(db, MAP, owner("nobody")).erased.events).toBe(0);
    expect(tags(db, "events")).toHaveLength(5);
  });

  it("a child whose parent the map does not declare, or declares no key for, is not selected", () => {
    const db = database();
    const without = {
      collections: { pause_assignees: CHILD },
    };
    expect(erasedByMap(db, without, owner("u1")).notSelected).toEqual(["pause_assignees"]);
    const keyless = {
      collections: {
        pauses: collection(ErasureAction.Delete, {}, { seq: DataKind.None }),
        pause_assignees: CHILD,
      },
    };
    expect(erasedByMap(db, keyless, owner("u1")).notSelected).toEqual([
      "pause_assignees",
      "pauses",
    ]);
  });

  it("owes a rewrite when only one of a collection's multiple where clauses matches an unerased row", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE agboss_file_rewrites (id INTEGER PRIMARY KEY CHECK (id = 1), owed INTEGER NOT NULL, done INTEGER NOT NULL);
      INSERT INTO agboss_file_rewrites VALUES (1, 0, 0);
      CREATE TABLE agboss_tree_fences (tenant_id TEXT, root_execution_id TEXT, owner_id TEXT, thread_id TEXT);
      CREATE TABLE execution_ids (execution_id TEXT PRIMARY KEY, tenant_id TEXT, root_execution_id TEXT);
      CREATE TABLE a2a_tasks (tenant_id TEXT, task_id TEXT, owner_id TEXT, context_id TEXT);
      CREATE TABLE a2a_messages (tenant_id TEXT, task_id TEXT, owner_id TEXT, body TEXT);
      INSERT INTO a2a_tasks VALUES ('t', 'other-task', 'u2', 'ctx-2');
      INSERT INTO a2a_messages VALUES ('t', 'orphan-task', 'u1', 'secret');
    `);
    const report = erasedByMap(db, A2A_TASK_DATA_MAP, owner("u1"));
    expect(report.erased.a2a_messages).toBe(1);
    expect(db.prepare("SELECT owed FROM agboss_file_rewrites WHERE id = 1").get()?.owed).toBe(1);
  });
});
