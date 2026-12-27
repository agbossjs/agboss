/**
 * #1689: the SQLite tree-data probe derived from a data map, on its own — which collections it reads (an erasure's: never a
 * `Keep` one, never one with no tenant key, never a table the file lacks) and by which keys (root, any execution, the thread
 * asked), each within the tree's tenant.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  DataKey,
  DataKind,
  ErasureAction,
  type DataMap,
} from "../../../src/infrastructure/data-map.js";
import { sqliteHoldsDataOf } from "../../../src/infrastructure/sqlite/sqlite-erase-by-map.js";
import { markedLeaseEnded } from "../../../src/infrastructure/sqlite/sqlite-erasure-trees.js";
import { EXECUTION_LEASES_SCHEMA } from "../../../src/infrastructure/sqlite/sqlite-lease-schema.js";
import { EXECUTION_IDS_SCHEMA } from "../../../src/infrastructure/sqlite/sqlite-tables.js";

const columns = (...names: string[]) =>
  Object.fromEntries(names.map((name) => [name, DataKind.None]));

const MAP: DataMap = {
  collections: {
    by_root: {
      erasure: ErasureAction.Delete,
      keys: { [DataKey.Tenant]: "tenant_id", [DataKey.Root]: "root_id" },
      columns: columns("tenant_id", "root_id"),
    },
    by_execution: {
      erasure: ErasureAction.Delete,
      keys: { [DataKey.Tenant]: "tenant_id", [DataKey.Execution]: "run_id" },
      columns: columns("tenant_id", "run_id"),
    },
    by_thread: {
      erasure: ErasureAction.PayloadTombstone,
      keys: { [DataKey.Tenant]: "tenant_id", [DataKey.Thread]: "thread_id" },
      columns: columns("tenant_id", "thread_id"),
    },
    kept: {
      erasure: ErasureAction.Keep,
      keys: { [DataKey.Tenant]: "tenant_id", [DataKey.Root]: "root_id" },
      columns: columns("tenant_id", "root_id"),
    },
    no_tenant: {
      erasure: ErasureAction.Delete,
      keys: { [DataKey.Root]: "root_id" },
      columns: columns("root_id"),
    },
    missing_table: {
      erasure: ErasureAction.Delete,
      keys: { [DataKey.Tenant]: "tenant_id", [DataKey.Root]: "root_id" },
      columns: columns("tenant_id", "root_id"),
    },
  },
};

function file(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE by_root (tenant_id TEXT, root_id TEXT);
    CREATE TABLE by_execution (tenant_id TEXT, run_id TEXT);
    CREATE TABLE by_thread (tenant_id TEXT, thread_id TEXT);
    CREATE TABLE kept (tenant_id TEXT, root_id TEXT);
    CREATE TABLE no_tenant (root_id TEXT);
    INSERT INTO by_root VALUES ('t', 'root-a');
    INSERT INTO by_execution VALUES ('t', 'child-b');
    INSERT INTO by_thread VALUES ('t', 'thread-c');
    INSERT INTO kept VALUES ('t', 'kept-root');
    INSERT INTO no_tenant VALUES ('lonely-root');`);
  return database;
}

const tree = (rootExecutionId: string, executionIds: string[] = [], threadId?: string) => ({
  tenantId: "t",
  rootExecutionId,
  executionIds,
  ...(threadId === undefined ? {} : { threadId }),
});

describe("#1689: the SQLite probe of a data map", () => {
  it("holds a tree by its root, by any of its executions or its root as one, and by the thread asked — in its tenant only", () => {
    const database = file();

    expect(sqliteHoldsDataOf(database, MAP, tree("root-a"))).toBe(true);
    expect(sqliteHoldsDataOf(database, MAP, tree("root-x", ["child-b"]))).toBe(true);
    expect(sqliteHoldsDataOf(database, MAP, tree("child-b"))).toBe(true);
    expect(sqliteHoldsDataOf(database, MAP, tree("root-x", [], "thread-c"))).toBe(true);
    expect(sqliteHoldsDataOf(database, MAP, tree("root-x", ["child-y"], "thread-z"))).toBe(false);
    expect(sqliteHoldsDataOf(database, MAP, { ...tree("root-a"), tenantId: "other" })).toBe(false);
  });

  it("never reads a collection an erasure keeps, one with no tenant key, or a table the file does not have", () => {
    const database = file();

    expect(sqliteHoldsDataOf(database, MAP, tree("kept-root"))).toBe(false);
    expect(sqliteHoldsDataOf(database, MAP, tree("lonely-root"))).toBe(false);
  });
});

describe("#1689: markedLeaseEnded", () => {
  it("returns false when the execution id is absent in the tenant, and true while recording ended_token when present", () => {
    const database = new DatabaseSync(":memory:");
    database.exec(EXECUTION_IDS_SCHEMA);
    database.exec(EXECUTION_LEASES_SCHEMA);
    database
      .prepare(
        "INSERT INTO execution_ids (execution_id, tenant_id, root_execution_id) VALUES ('root-1', 't1', 'root-1')",
      )
      .run();
    database
      .prepare(
        "INSERT INTO execution_leases (tenant_id, root_execution_id, holder_instance_id, lease_epoch, expires_at, released) VALUES ('t1', 'root-1', 'inst-1', 7, 100, 1)",
      )
      .run();

    expect(markedLeaseEnded(database, { tenantId: "t1", rootExecutionId: "unclaimed" })).toBe(
      false,
    );
    expect(markedLeaseEnded(database, { tenantId: "t2", rootExecutionId: "root-1" })).toBe(false);
    expect(markedLeaseEnded(database, { tenantId: "t1", rootExecutionId: "root-1" })).toBe(true);
    const row = database
      .prepare("SELECT ended_token FROM execution_ids WHERE execution_id = 'root-1'")
      .get();
    expect(row).toEqual({ ended_token: 7 });
  });
});
