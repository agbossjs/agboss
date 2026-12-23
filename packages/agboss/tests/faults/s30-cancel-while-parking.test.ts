import { faultSuite } from "../../src/testing/faults/index.js";
import { sqliteFaultTarget } from "./sqlite-target.js";

/**
 * #1694 — scenario 30 — a cancel on another pod lands while the holder of an `Immediate`-paused
 * tree parks: the undo runs once on a lease above the pause's fence, nothing is charged, the order
 * ends cancelled. On SQLite pods.
 */
faultSuite({
  ...sqliteFaultTarget(),
  scenarios: ["s30-cancel-while-parking"],
});
