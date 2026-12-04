/**
 * #526 AC2 (was #481 AC3, #500 AC4, #501, #505 AC5): the core's SQLite stores — two instances, two
 * connections to one temporary file, so `BEGIN IMMEDIATE` is tested between connections — pass
 * `storeConformance`: every contract they claim and the store set's cases.
 */
import { describe } from "vitest";
import { storeConformance } from "../../src/testing/contracts/index.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { sqliteStores } from "./contracts/core-store-sets.js";
import { storesOfShard } from "./contracts/mutation-subset.js";

describe("#526 AC2: the core's SQLite stores pass storeConformance", () => {
  // #533: a schedule on SQLite opens a file and two connections, so the explorer looks 5 steps deep
  storeConformance({
    name: "SQLite",
    stores: storesOfShard(sqliteStores()),
    interleavings: { depth: 5, walks: 50 },
    erasure: sqliteErasureTarget(),
  });
});
