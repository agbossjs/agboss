/**
 * #1472: the core's SQLite stores run the erasure contract: a canary in every field, one scope erased, the file's own rows read.
 */
import { erasureContract } from "../../src/testing/contracts/erasure.contract.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";

erasureContract(sqliteErasureTarget());
