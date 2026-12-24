/**
 * #1529: a file the released 0.1.2 baseline wrote (stamp `MIGRATED_FROM`, 107) is migrated at open, never
 * refused — its stamp moves to this build's and `agboss_tree_fences` gains `pending_steer` by the file's
 * shape, its rows kept; a crash between the stamp and the column is finished by the next open; any older
 * stamp is still refused.
 */
import { describe, expect, it } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import {
  openSqliteDatabase,
  SQLITE_SCHEMA_VERSION,
} from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import {
  MIGRATED_FROM,
  stampOf,
} from "../../../src/infrastructure/sqlite/sqlite-schema-version.js";
import {
  PENDING_FROM,
  SENT_KEY,
} from "../../../src/infrastructure/sqlite/sqlite-outbound-call-schema.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;

/** A file as 0.1.2 left it: today's schema without `pending_steer`, stamped `stamp`, one fence row kept. */
function releasedFile(stamp: number): string {
  const path = temporarySqlitePath();
  connectionTo(path).onDestroy();
  const old = openSqliteDatabase(path);
  old.exec("ALTER TABLE agboss_tree_fences DROP COLUMN pending_steer");
  old
    .prepare(
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, cancel_requested_at) VALUES (?, ?, 1)",
    )
    .run(TREE.tenantId, TREE.rootExecutionId);
  old.prepare("UPDATE agboss_schema SET version = ? WHERE id = 1").run(stamp);
  old.close();
  return path;
}

const versionOf = (path: string): number => {
  const database = openSqliteDatabase(path);
  try {
    return stampOf(database);
  } finally {
    database.close();
  }
};

describe("#1529: the 0.1.2 baseline is migrated, not refused", () => {
  it("a 0.1.2 file opens: stamped with this build's version, pending_steer added, its rows kept", () => {
    expect(MIGRATED_FROM).toBe(107);
    expect(SQLITE_SCHEMA_VERSION).toBe(112);
    const path = releasedFile(MIGRATED_FROM);

    const connection = connectionTo(path);

    expect(versionOf(path)).toBe(SQLITE_SCHEMA_VERSION);
    expect(connection.columnsOf("agboss_tree_fences")).toContain("pending_steer");
    const row = connection.database
      .prepare(
        "SELECT cancel_requested_at, pending_steer FROM agboss_tree_fences WHERE root_execution_id = ?",
      )
      .get(TREE.rootExecutionId);
    expect(row).toEqual({ cancel_requested_at: 1, pending_steer: null });
    // the column as a fresh file declares it: TEXT
    const declared = connection.database
      .prepare(
        "SELECT type FROM pragma_table_info('agboss_tree_fences') WHERE name = 'pending_steer'",
      )
      .get();
    expect(declared).toEqual({ type: "TEXT" });
    connection.onDestroy();
    // a second open finds it current: nothing added twice
    expect(connectionTo(path).columnsOf("agboss_tree_fences")).toContain("pending_steer");
  });

  it("a crash between the stamp and the column is finished by the next open (the column is keyed by the shape)", () => {
    const path = releasedFile(SQLITE_SCHEMA_VERSION);

    const connection = connectionTo(path);

    expect(connection.columnsOf("agboss_tree_fences")).toContain("pending_steer");
    expect(versionOf(path)).toBe(SQLITE_SCHEMA_VERSION);
  });

  it("a stamp below the 0.1.2 baseline is still refused, its file untouched", () => {
    const path = releasedFile(MIGRATED_FROM - 1);

    expect(() => connectionTo(path)).toThrow(StoreError.SchemaMissing);
    expect(versionOf(path)).toBe(MIGRATED_FROM - 1);
  });
});

describe("#1614 AC2: a 107 and a 108 file gain the root queue at open", () => {
  /** A file as 0.1.3 left it: today's schema without `root_execution_queue`, stamped `stamp`, one fence row kept. */
  function fileWithoutQueue(stamp: number): string {
    const path = releasedFile(stamp);
    const old = openSqliteDatabase(path);
    old.exec("DROP TABLE root_execution_queue");
    old.close();
    return path;
  }

  for (const stamp of [107, 108]) {
    it(`AC2: a ${String(stamp)} file opens with the root queue table, stamped as this build, its rows kept`, () => {
      const path = fileWithoutQueue(stamp);

      const connection = connectionTo(path);

      expect(connection.columnsOf("root_execution_queue")).toContain("payload");
      expect(versionOf(path)).toBe(SQLITE_SCHEMA_VERSION);
      expect(
        connection.database
          .prepare("SELECT cancel_requested_at FROM agboss_tree_fences WHERE root_execution_id = ?")
          .get(TREE.rootExecutionId),
      ).toEqual({ cancel_requested_at: 1 });
    });
  }
});

describe("#1689: root_execution_queue.payload_codec is added to a file that lacks it", () => {
  it("an older file's table gains payload_codec, declared TEXT as a fresh file declares it, its rows kept", () => {
    const path = temporarySqlitePath();
    connectionTo(path).onDestroy();
    const old = openSqliteDatabase(path);
    old.exec("ALTER TABLE root_execution_queue DROP COLUMN payload_codec");
    old.close();

    const connection = connectionTo(path);

    expect(connection.columnsOf("root_execution_queue")).toContain("payload_codec");
    const declared = connection.database
      .prepare(
        "SELECT type FROM pragma_table_info('root_execution_queue') WHERE name = 'payload_codec'",
      )
      .get();
    expect(declared).toEqual({ type: "TEXT" });
    connection.onDestroy();
  });
});

describe("#1843: a 0.1.3 file gains the indexes a call is settled and watched by", () => {
  it("opens stamped as this build, both indexes made and used, its calls kept", () => {
    const path = releasedFile(109);
    const old = openSqliteDatabase(path);
    old.exec("DROP INDEX outbound_calls_by_sent_key; DROP INDEX outbound_calls_pending_from;");
    old.close();

    const { database } = connectionTo(path);
    const planOf = (sql: string): string =>
      JSON.stringify(database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all());

    expect(versionOf(path)).toBe(SQLITE_SCHEMA_VERSION);
    expect(
      planOf(`SELECT seq FROM outbound_calls WHERE tenant_id = 't' AND ${SENT_KEY} = 'k'`),
    ).toContain("outbound_calls_by_sent_key");
    expect(
      planOf(
        `SELECT COUNT(*) FROM outbound_calls WHERE status = 'pending' AND erased = 0 AND ${PENDING_FROM} < 'x'`,
      ),
    ).toContain("outbound_calls_pending_from");
  });

  it("a call whose record is no JSON stops neither the opening nor a write of its row", () => {
    const path = releasedFile(109);
    const old = openSqliteDatabase(path);
    old.exec("DROP INDEX outbound_calls_by_sent_key; DROP INDEX outbound_calls_pending_from;");
    old.exec(
      "INSERT INTO outbound_calls (scope_key, idempotency_key, name, tenant_id, root_execution_id, status, record) VALUES ('s', 'i', 'charge', 'default', 'root-1', 'pending', 'no json')",
    );
    old.close();

    const { database } = connectionTo(path);
    database.exec("UPDATE outbound_calls SET record = 'nor this'");

    expect(versionOf(path)).toBe(SQLITE_SCHEMA_VERSION);
    expect(database.prepare("SELECT record FROM outbound_calls").all()).toEqual([
      { record: "nor this" },
    ]);
  });
});
