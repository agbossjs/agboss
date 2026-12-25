/** #1664 AC1: the reflection rollup contract on the core's in-memory store and its SQLite one. */
import { reflectionRollupContract } from "../../src/testing/contracts/index.js";
import { inMemoryReflection, sqliteReflection } from "./contracts/reflection-targets.js";

reflectionRollupContract(inMemoryReflection());
reflectionRollupContract(sqliteReflection());
