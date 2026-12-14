/**
 * #1604: an erased tree's marks on the core's two lease stores — in memory and SQLite (two instances, two connections to
 * one file) — through the published contract's own cases (`LEASE_ERASED_MARK_CASES`), as an external store runs them:
 * a pause, a cancel, a stop, an unpause, the framework's hold raised and cleared, each refused with
 * `ExecutionError.Erased` and nothing written.
 */
import { pingOf, registerContract } from "../../src/testing/contracts/define.js";
import { LEASE_ERASED_MARK_CASES } from "../../src/testing/contracts/execution-lease-erased-marks.cases.js";
import { inMemoryStores, sqliteStores } from "./contracts/core-store-sets.js";

for (const stores of [inMemoryStores(), sqliteStores()]) {
  if (stores.executionLease === undefined) throw new Error("the core's stores have a lease store");
  registerContract(
    "lease contract",
    stores.executionLease as never,
    [{ title: "an erased tree's marks (#1604)", cases: LEASE_ERASED_MARK_CASES }],
    pingOf,
  );
}
