/** #1616 M1: a fair claim on SQLite finds its tenants and each one's row by index seeks: no step reads the queued rows one by one. */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import {
  fairRowOf,
  hasClaimableRow,
  hasRowUnderCap,
} from "../../src/infrastructure/sqlite/sqlite-fair-claim.js";
import {
  claimedRootOf,
  shadowRowOf,
  type RootClaim,
} from "../../src/infrastructure/sqlite/sqlite-root-queue-claim.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { waitingSharesOf } from "../../src/infrastructure/sqlite/sqlite-waiting-tenants.js";
import { ROOT_LEVEL } from "../../src/infrastructure/tenant-fairness.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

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

describe("#1616: the plan of a root claim with no fairness", () => {
  const BUILD: Pick<RootClaim, "eligibility" | "codecs"> = {
    eligibility: { buildSequence: 1, entries: [{ snapshotHash: "h1", entryKey: "w:s" }] },
    codecs: { known: ["c1"], giveUpBefore: new Date(0) },
  };

  it.each([
    { name: "any build", reads: { eligibility: undefined, codecs: undefined } },
    { name: "a build's allowlist and the payload codecs it reads", reads: BUILD },
  ])("$name: the longest waiting root is the first of an index, nothing is sorted", ({ reads }) => {
    const steps = plansOf((database) =>
      claimedRootOf(database, { ...reads, fairness: undefined, at: 0, instanceId: "i" }),
    );

    expect(steps[0]).toBe("SCAN f USING INDEX root_execution_queue_oldest");
    expect(steps.filter((step) => step.includes("TEMP B-TREE"))).toEqual([]);
  });
});

describe("#1609: whether a child can be claimed", () => {
  it("reads what the tenants have at work only for a cap", () => {
    const readsRunning = (maxConcurrentPerTenant: number | undefined): boolean =>
      plansOf((database) =>
        hasClaimableRow(
          database,
          { sql: "", params: [] },
          { strategy: QueueBalancingStrategy.TenantRoundRobin, maxConcurrentPerTenant },
          0,
        ),
      ).some((step) => /running|active_/u.test(step));

    expect(readsRunning(1)).toBe(true);
    expect(readsRunning(undefined)).toBe(false);
  });
});

describe.each(TABLES)("#1616 M1: the plan of a fair claim on %s", (table) => {
  it.each(Object.values(QueueBalancingStrategy))(
    "%s, with a cap: every queue row is found by an index",
    (strategy) => {
      const steps = plansOf((database) => {
        const fairness = { strategy, maxConcurrentPerTenant: 2, excludeTenantIds: ["x"] };
        fairRowOf(database, { table, eligible: { sql: "", params: [] } }, fairness, 0);
        hasRowUnderCap(database, table, fairness, 0);
        if (table === "child_execution_queue")
          hasClaimableRow(database, { sql: "", params: [] }, fairness, 0);
        waitingSharesOf(
          database,
          table === "root_execution_queue" ? ROOT_LEVEL : { queue: "child", depth: 2 },
          fairness,
        );
        if (table === "root_execution_queue") shadowRowOf(database, { sql: "", params: [] });
      });
      // of each queue: the tenants and their first rows by the tenants' index, the claimed ones by the running index, one row by its key
      const own = steps.filter((step) =>
        /^(SCAN|SEARCH) (f|n|q|child_execution_queue|root_execution_queue)\b/.test(step),
      );
      expect(own.length).toBeGreaterThan(5);
      expect(
        own.filter(
          (step) =>
            !/INTEGER PRIMARY KEY|_(tenants|running|isolated|oldest|shadows)\b|sqlite_autoindex/.test(
              step,
            ),
        ),
      ).toEqual([]);
      expect(own.some((step) => step.includes("_shadows"))).toBe(table === "root_execution_queue");
      // the first row of an index, never a sort of what is queued
      expect(steps.filter((step) => /TEMP B-TREE FOR (LAST|RIGHT)/.test(step))).toEqual([]);
    },
  );
});

describe("#1616: uncapped fair claim avoids scanning running rows", () => {
  it.each([QueueBalancingStrategy.TenantRoundRobin, QueueBalancingStrategy.TenantWeighted])(
    "fairRowOf and hasRowUnderCap skip active counts when %s has no cap",
    (strategy) => {
      const { database } = connectionTo(temporarySqlitePath());
      const prepared = vi.spyOn(database, "prepare");
      fairRowOf(
        database,
        { table: "root_execution_queue", eligible: { sql: "", params: [] } },
        { strategy },
        0,
      );
      hasRowUnderCap(database, "root_execution_queue", { strategy }, 0);
      const sqls = prepared.mock.calls.map(([sql]) => sql);
      prepared.mockRestore();
      const withActive = sqls.filter((sql) => sql.includes("active (tenant_id, n) AS"));
      expect(withActive.length).toBeGreaterThan(0);
      expect(
        withActive.every((sql) =>
          sql.includes("active (tenant_id, n) AS (SELECT NULL, 0 WHERE 0)"),
        ),
      ).toBe(true);
    },
  );
});

describe("#1616: the order of a root claim with no fairness", () => {
  it("is the time queued, then the id, whichever tenant and whichever row came first", async () => {
    const path = temporarySqlitePath();
    const roots = new SqliteRootExecutionQueueRepository(
      connectionTo(path),
      storeClockOf(new VirtualClock()),
      applicationOn(path),
    );
    // 40 rows of 3 tenants over 6 instants, saved in an order that is neither the time's nor the id's
    const rows = Array.from({ length: 40 }, (_, index) => {
      const number = (index * 17) % 40;
      return { id: `r-${String(number).padStart(2, "0")}`, at: (number * 7) % 6 };
    });
    for (const [index, { id, at }] of rows.entries())
      await roots.enqueue(
        queuedRoot(id, {
          tenantId: `t-${String(index % 3)}`,
          threadId: id,
          queuedAt: new Date(Date.parse("2026-01-05T09:00:00Z") + at),
        }),
      );
    const claimed: (string | undefined)[] = [];
    for (let index = 0; index <= rows.length; index += 1)
      claimed.push((await roots.claimNextQueued())?.executionId);

    const expected = rows
      .toSorted((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
      .map((row) => row.id);
    expect(claimed).toEqual([...expected, undefined]);
  });
});
