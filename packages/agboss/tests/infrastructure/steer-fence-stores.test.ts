/**
 * #1529: an operator's pending directive on a tree (`recordSteer`, `pendingSteerOf`, `claimSteer`,
 * `clearSteer`) and its erasure side on the core's two lease stores — in memory and SQLite (two instances, two connections to one
 * file) — through the published contract's own cases (`LEASE_STEER_CASES`), as an external store runs them.
 */
import { pingOf, registerContract } from "../../src/testing/contracts/define.js";
import { LEASE_STEER_CASES } from "../../src/testing/contracts/execution-lease-steer.cases.js";
import { LEASE_STEER_ERASURE_CASES } from "../../src/testing/contracts/execution-lease-steer-erasure.cases.js";
import { inMemoryStores, sqliteStores } from "./contracts/core-store-sets.js";

for (const stores of [inMemoryStores(), sqliteStores()]) {
  if (stores.executionLease === undefined) throw new Error("the core's stores have a lease store");
  registerContract(
    "lease contract",
    stores.executionLease as never,
    [
      {
        title: "an operator's pending directive (#1529)",
        cases: [...LEASE_STEER_CASES, ...LEASE_STEER_ERASURE_CASES],
      },
    ],
    pingOf,
  );
}
