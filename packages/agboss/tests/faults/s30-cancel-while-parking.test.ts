import { faultSuite } from "../../src/testing/faults/index.js";
import { sqliteFaultTarget } from "./sqlite-target.js";

/**
 * #1694 — scenario 30 — a cancel on another pod lands while the holder of an `Immediate`-paused
 * tree parks: the undo runs once on a lease above the pause's fence, nothing is charged, the order
 * ends cancelled. Scenario 30b (#1609): the answer's own resume comes only after that end, and is
 * refused as closed. On SQLite pods.
 */
faultSuite({
  ...sqliteFaultTarget(),
  scenarios: ["s30-cancel-while-parking", "s30b-resume-after-cancelled-end"],
});
