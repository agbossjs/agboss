import { faultSuite } from "../../src/testing/faults/index.js";
import { sqliteFaultTarget } from "./sqlite-target.js";

/**
 * #1700 — scenario 31 — a charge that declines meets an `Immediate` pause from another pod at its
 * error write: the order fails once, its reservation released once above the fence, the declined
 * charge never run again. On SQLite pods.
 */
faultSuite({
  ...sqliteFaultTarget(),
  scenarios: ["s31-failed-charge-vs-pause"],
});
