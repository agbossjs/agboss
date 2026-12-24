/**
 * #1689: the core's in-memory stores, over one `InMemoryDatabase`, run the tree-data probe contract — every store answers
 * `holdsDataOf`, and the GC of fence rows built on the answers leaves what an erasure by owner or thread finds unchanged. The
 * SQLite stores run it here too, beside `storeConformance` (their erasure world).
 */
import { treeDataProbeContract } from "../../src/testing/contracts/index.js";
import { inMemoryProbeTarget } from "./contracts/in-memory-probe-world.js";
import { sqliteClusterErasureTarget, sqliteErasureTarget } from "./contracts/erasure-world.js";

treeDataProbeContract(inMemoryProbeTarget());
// also inside the SQLite storeConformance; here so a mutation shard of a SQLite store runs it without the whole set
treeDataProbeContract(sqliteErasureTarget());
// #1689 re-review: the shape of a cluster lease store (Redis) — it declares that it keeps the fence rows, and passes
treeDataProbeContract(sqliteClusterErasureTarget());
