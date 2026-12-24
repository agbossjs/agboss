/**
 * #786 AC3: the wake demand contract over every store set of the core — the in-memory defaults, SQLite, and SQLite with its
 * leases in a cluster, whose lease rows cannot say whether a lease is live.
 */
import { wakeDemandContract } from "../../src/testing/contracts/wake-demand.contract.js";
import { sqliteClusterErasureTarget, sqliteErasureTarget } from "./contracts/erasure-world.js";
import { inMemoryWakeTarget } from "./contracts/wake-demand-world.js";

wakeDemandContract(inMemoryWakeTarget());
wakeDemandContract(sqliteErasureTarget());
wakeDemandContract(sqliteClusterErasureTarget());
