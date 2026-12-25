/**
 * #1620 AC1 on real stores: an application whose stores are all SQLite rows. A dry run leaves every
 * table of the file as it was (the fenced effects, outbound calls, turns, history, pauses, checkpoints,
 * leases); a real execution after it does write, so the comparison can see a write at all.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { DryRunSqliteApplication, live, resetLive, starts } from "./fixtures/dry-run.workflow.js";

const file = sqliteFilePerTest();
const test = testWith(DryRunSqliteApplication, { storage: "listed" });
const input = { orderId: "7" };

/** The tables of the rate limiter: the framework's own background slots are no rows of a run. */
const OWN_SLOTS: Readonly<Record<string, string>> = {
  rate_limit_slots: "WHERE slot_key NOT LIKE '@agboss/%'",
  rate_limit_window_entries: "WHERE window_key NOT LIKE '@agboss/%'",
};

/** The row count of every table of the file. */
function countsOf(): Record<string, number> {
  const database = new DatabaseSync(file.path, { readOnly: true });
  try {
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    return Object.fromEntries(
      tables.map(({ name }) => [
        name,
        (
          database
            .prepare(`SELECT COUNT(*) AS n FROM "${name}" ${OWN_SLOTS[name] ?? ""}`)
            .get() as { n: number }
        ).n,
      ]),
    );
  } finally {
    database.close();
  }
}

const BOOKKEEPING = ["cost_ledger_entries_pruned", "cost_ledger_max_spend"];

/** The counts without the cost ledger's own bookkeeping tables. */
const withoutLedgerBookkeeping = (counts: Record<string, number>): Record<string, number> =>
  Object.fromEntries(Object.entries(counts).filter(([name]) => !BOOKKEEPING.includes(name)));

beforeEach(resetLive);

describe("#1620 AC1 a dry run on SQLite stores", () => {
  test("AC1: every write step is simulated and no table of the file changes", async ({ app }) => {
    await app.ready();
    const before = countsOf();

    for (const kind of [
      "runOnce",
      "sendOnce",
      "fenced",
      "atLeastOnce",
      "ambient",
      "twice",
    ] as const)
      await app.simulate(starts[kind] as never, input as never);

    // the cost ledger is live by design (a dry run's model spend is metered): its own bookkeeping may move
    expect(withoutLedgerBookkeeping(countsOf())).toEqual(withoutLedgerBookkeeping(before));
    expect(live.ledger + live.provider + live.fences + live.mails + live.ambient).toBe(0);
  });

  test("AC1: the same step really executed writes rows, and runs live under the key the dry run saw", async ({
    app,
  }) => {
    await app.ready();
    await app.simulate(starts.runOnce as never, input as never);
    const before = countsOf();

    await app.execute(starts.runOnce as never, input as never);

    expect(live.ledger).toBe(1);
    expect(countsOf()).not.toEqual(before);
  });
});
