/**
 * #1596: a cluster lease store runs the erasure contract — `ClusterExecutionLeaseRepository` over the in-memory cluster
 * double and SQLite's lease store, the rest of the stores on the same file: the steer and the pause reason it hands to the
 * database's fence row are planted through it, swept from the file and erased there.
 */
import { erasureContract } from "../../src/testing/contracts/erasure.contract.js";
import { sqliteClusterErasureTarget } from "./contracts/erasure-world.js";

erasureContract(sqliteClusterErasureTarget());
