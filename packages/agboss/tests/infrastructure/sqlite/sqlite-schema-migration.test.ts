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
import { inspectedSqliteSchema } from "../../../src/storage/sqlite-schema-report.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;

/** A file as 0.1.2 left it: today's schema without `pending_steer` and `hold_action_at`, stamped `stamp`, one fence row kept. */
function releasedFile(stamp: number): string {
  const path = temporarySqlitePath();
  connectionTo(path).onDestroy();
  const old = openSqliteDatabase(path);
  old.exec("ALTER TABLE agboss_tree_fences DROP COLUMN pending_steer");
  old.exec("ALTER TABLE agboss_tree_fences DROP COLUMN hold_action_at");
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
    expect(SQLITE_SCHEMA_VERSION).toBe(119);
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
    // #786: when a hold's policy acts next, empty until a worker's look plans it
    expect(connection.columnsOf("agboss_tree_fences")).toContain("hold_action_at");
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

describe("#1689: the GC of fence rows' columns and index are added to a file that lacks them", () => {
  it("a 0.1.3 file opens with lease_ended_at, ended_token, fence_collected (INTEGER) and the lease-end index, its rows kept", () => {
    const path = temporarySqlitePath();
    connectionTo(path).onDestroy();
    const old = openSqliteDatabase(path);
    old.exec("DROP INDEX agboss_tree_fences_lease_ended");
    old.exec("DROP INDEX execution_leases_ended");
    old.exec("DROP INDEX execution_ids_fence_marks");
    old.prepare("UPDATE agboss_schema SET version = 109 WHERE id = 1").run();
    old.exec("ALTER TABLE agboss_tree_fences DROP COLUMN lease_ended_at");
    old.exec("ALTER TABLE execution_ids DROP COLUMN ended_token");
    old.exec("ALTER TABLE execution_ids DROP COLUMN fence_collected");
    old
      .prepare(
        "INSERT INTO execution_ids (execution_id, tenant_id, root_execution_id) VALUES (?, ?, ?)",
      )
      .run("root-1", "default", "root-1");
    old.close();

    const connection = connectionTo(path);

    const typeOf = (table: string, column: string): unknown =>
      connection.database
        .prepare(`SELECT type FROM pragma_table_info('${table}') WHERE name = ?`)
        .get(column);
    // a 0.1.3 file gets this build's stamp at open: a 0.1.3 build then refuses it (it would ignore a collected tree's last token)
    expect(versionOf(path)).toBe(SQLITE_SCHEMA_VERSION);
    expect(typeOf("agboss_tree_fences", "lease_ended_at")).toEqual({ type: "INTEGER" });
    expect(typeOf("execution_ids", "ended_token")).toEqual({ type: "INTEGER" });
    expect(typeOf("execution_ids", "fence_collected")).toEqual({ type: "INTEGER" });
    const index = connection.database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get("agboss_tree_fences_lease_ended");
    expect(String((index as { sql: unknown } | undefined)?.sql)).toMatch(
      /\(lease_ended_at, tenant_id, root_execution_id\) WHERE lease_ended_at IS NOT NULL/u,
    );
    // the lease sweep's own index comes in the same step
    const swept = connection.database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get("execution_leases_ended");
    expect(String((swept as { sql: unknown } | undefined)?.sql)).toMatch(
      /\(expires_at, tenant_id, root_execution_id\) WHERE released IN \(1, 2\)/u,
    );
    expect(
      connection.database
        .prepare("SELECT ended_token, fence_collected FROM execution_ids WHERE execution_id = ?")
        .get("root-1"),
    ).toEqual({ ended_token: null, fence_collected: null });
    connection.onDestroy();
  });
});

describe("#1621: the source of a fork is added to a file that lacks it", () => {
  it("a file without forked_from opens with it (TEXT) and its index, its rows kept with none", () => {
    const path = temporarySqlitePath();
    connectionTo(path).onDestroy();
    const old = openSqliteDatabase(path);
    old.exec("DROP INDEX agboss_tree_fences_forked_from");
    old.exec("ALTER TABLE agboss_tree_fences DROP COLUMN forked_from");
    old.exec("INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES ('t', 'r')");
    old.close();

    const connection = connectionTo(path);
    const { database } = connection;

    expect(
      database
        .prepare("SELECT type FROM pragma_table_info('agboss_tree_fences') WHERE name = ?")
        .get("forked_from"),
    ).toEqual({ type: "TEXT" });
    const index = database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get("agboss_tree_fences_forked_from");
    expect(String(index?.sql)).toMatch(
      /\(tenant_id, forked_from, root_execution_id\) WHERE forked_from IS NOT NULL/u,
    );
    expect(database.prepare("SELECT forked_from FROM agboss_tree_fences").all()).toEqual([
      { forked_from: null },
    ]);
    connection.onDestroy();
  });
});

describe("#1689: what a migrated file has still to apply", () => {
  it("a released 0.1.3 file (108) has the root queue, the trees' ends, the wake demand, the fair claims, the reflection rollups and the experiments pending, stop-required; a 0.1.2 file (107) the steer's column too; a current one nothing", async () => {
    const at = (stamp: number): string => {
      const path = temporarySqlitePath();
      connectionTo(path).onDestroy();
      const file = openSqliteDatabase(path);
      file.prepare("UPDATE agboss_schema SET version = ? WHERE id = 1").run(stamp);
      file.close();
      return path;
    };

    const of013 = await inspectedSqliteSchema(at(108));
    expect(of013.rollout).toBe("stop-required");
    expect(of013.pending.map((step) => [step.name, step.version, step.safety])).toEqual([
      ["root-execution-queue", 109, "stop-required"],
      ["schema-min-reader-version", 110, "online-safe"],
      ["tree-ends-fence-gc", 111, "stop-required"],
      ["wake-refusals", 112, "online-safe"],
      ["outbound-call-settlement", 113, "stop-required"],
      ["fair-queue-claims", 114, "stop-required"],
      ["reflection-rollups", 115, "stop-required"],
      ["online-experiments", 116, "stop-required"],
      ["effect-undo-marks", 117, "stop-required"],
      ["live-fork-source", 118, "stop-required"],
      ["tree-fences-undos", 119, "stop-required"],
    ]);
    // the wake demand's step keeps the number of the trees' ends; no older build reads the file after any of the last seven
    expect(of013.pending.map((step) => step.minReaderVersion)).toEqual([
      109, 109, 111, 111, 113, 114, 115, 116, 117, 118, 119,
    ]);
    const ofDevelopment = await inspectedSqliteSchema(at(109));
    expect(ofDevelopment.pending.map((step) => step.name)).toEqual([
      "schema-min-reader-version",
      "tree-ends-fence-gc",
      "wake-refusals",
      "outbound-call-settlement",
      "fair-queue-claims",
      "reflection-rollups",
      "online-experiments",
      "effect-undo-marks",
      "live-fork-source",
      "tree-fences-undos",
    ]);
    const of012 = await inspectedSqliteSchema(at(107));
    expect(of012.pending.map((step) => step.name)).toEqual([
      "tree-fences-pending-steer",
      "root-execution-queue",
      "schema-min-reader-version",
      "tree-ends-fence-gc",
      "wake-refusals",
      "outbound-call-settlement",
      "fair-queue-claims",
      "reflection-rollups",
      "online-experiments",
      "effect-undo-marks",
      "live-fork-source",
      "tree-fences-undos",
    ]);
    expect((await inspectedSqliteSchema(at(112))).rollout).toBe("stop-required");
    expect((await inspectedSqliteSchema(at(113))).rollout).toBe("stop-required");
    expect((await inspectedSqliteSchema(at(114))).rollout).toBe("stop-required");
    expect((await inspectedSqliteSchema(at(115))).rollout).toBe("stop-required");
    expect((await inspectedSqliteSchema(at(116))).rollout).toBe("stop-required");
    expect((await inspectedSqliteSchema(at(117))).rollout).toBe("stop-required");
    expect((await inspectedSqliteSchema(at(118))).rollout).toBe("stop-required");
    expect((await inspectedSqliteSchema(at(SQLITE_SCHEMA_VERSION))).rollout).toBe("current");
  });
});

describe("a column of root_execution_queue is added to a file that lacks it", () => {
  // `payload_codec` #1689, `source_execution_id` #1665
  it.each(["payload_codec", "source_execution_id"])("%s, declared as a fresh file does", (name) => {
    const path = temporarySqlitePath();
    connectionTo(path).onDestroy();
    const old = openSqliteDatabase(path);
    old.exec(`ALTER TABLE root_execution_queue DROP COLUMN ${name}`);
    old.close();

    const connection = connectionTo(path);

    const declared = connection.database
      .prepare("SELECT type FROM pragma_table_info('root_execution_queue') WHERE name = ?")
      .get(name);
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
