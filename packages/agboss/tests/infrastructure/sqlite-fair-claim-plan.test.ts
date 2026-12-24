/** #1616 M1: a fair claim on SQLite finds its tenants and each one's row by index seeks: no step reads the queued rows one by one. */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { fairRowOf, hasRowUnderCap } from "../../src/infrastructure/sqlite/sqlite-fair-claim.js";
import { waitingSharesOf } from "../../src/infrastructure/sqlite/sqlite-waiting-tenants.js";
import { ROOT_LEVEL } from "../../src/infrastructure/tenant-fairness.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const TABLES = ["child_execution_queue", "root_execution_queue"] as const;

/** Every step of the plan of each statement `read` runs, in words. */
function plansOf(read: (database: DatabaseSync) => unknown): string[] {
  const { database } = connectionTo(temporarySqlitePath());
  const prepared = vi.spyOn(database, "prepare");
  read(database);
  const statements = prepared.mock.calls.map(([sql]) => sql);
  prepared.mockRestore();
  return statements.flatMap((sql) =>
    database
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...Array.from<SQLInputValue>({ length: sql.split("?").length - 1 }).fill(1))
      .map((step) => String(step.detail)),
  );
}

describe.each(TABLES)("#1616 M1: the plan of a fair claim on %s", (table) => {
  it.each(Object.values(QueueBalancingStrategy))(
    "%s, with a cap: every queue row is found by an index",
    (strategy) => {
      const steps = plansOf((database) => {
        const fairness = { strategy, maxConcurrentPerTenant: 2, excludeTenantIds: ["x"] };
        fairRowOf(database, { table, eligible: { sql: "", params: [] } }, fairness, 0);
        hasRowUnderCap(database, table, fairness, 0);
        waitingSharesOf(
          database,
          table === "root_execution_queue" ? ROOT_LEVEL : { queue: "child", depth: 2 },
          fairness,
        );
      });
      // of each queue: the tenants and their first rows by the tenants' index, the claimed ones by the running index, one row by its key
      const own = steps.filter((step) =>
        /^(SCAN|SEARCH) (f|n|q|child_execution_queue|root_execution_queue)\b/.test(step),
      );
      expect(own.length).toBeGreaterThan(5);
      expect(
        own.filter(
          (step) =>
            !/INTEGER PRIMARY KEY|_(tenants|running|isolated|oldest)\b|sqlite_autoindex/.test(step),
        ),
      ).toEqual([]);
      // the first row of an index, never a sort of what is queued
      expect(steps.filter((step) => /TEMP B-TREE FOR (LAST|RIGHT)/.test(step))).toEqual([]);
    },
  );
});
