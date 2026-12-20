/**
 * #1689: the core's in-memory stores, over one `InMemoryDatabase`, run the tree-data probe contract — every store answers
 * `holdsDataOf`, and the GC of fence rows built on the answers leaves what an erasure by owner or thread finds unchanged. The
 * SQLite stores run it inside `storeConformance` (their erasure world).
 */
import { treeDataProbeContract } from "../../src/testing/contracts/index.js";
import { inMemoryProbeTarget } from "./contracts/in-memory-probe-world.js";

treeDataProbeContract(inMemoryProbeTarget());
