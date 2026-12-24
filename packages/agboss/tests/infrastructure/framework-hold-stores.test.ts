/**
 * #1458: the framework's hold on a tree (`raiseFrameworkHold`, `clearFrameworkHold`, `listFrameworkHolds`, the
 * `hold` of `pauseOf`) on the core's two lease stores — in memory and SQLite (two instances, two connections to
 * one file) — through the published contract's own cases (`LEASE_HOLD_CASES`), as an external store runs them.
 */
import { pingOf, registerContract } from "../../src/testing/contracts/define.js";
import { LEASE_HOLD_CASES } from "../../src/testing/contracts/execution-lease-hold.cases.js";
import { LEASE_HOLD_UNKNOWN_CASES } from "../../src/testing/contracts/execution-lease-hold-unknown.cases.js";
import { inMemoryStores, sqliteStores } from "./contracts/core-store-sets.js";

for (const stores of [inMemoryStores(), sqliteStores()]) {
  if (stores.executionLease === undefined) throw new Error("the core's stores have a lease store");
  registerContract(
    "lease contract",
    stores.executionLease as never,
    [
      { title: "a tree's framework hold (#1458)", cases: LEASE_HOLD_CASES },
      { title: "a hold of an unknown reason (#1851)", cases: LEASE_HOLD_UNKNOWN_CASES },
    ],
    pingOf,
  );
}
