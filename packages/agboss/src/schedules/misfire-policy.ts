/** What a schedule does with a slot it was too late for (#1615). */
export enum ScheduleMisfirePolicy {
  /** Fire the latest missed slot if it is within the grace; drop the others. The default. */
  FireLatestWithinGrace = "fire-latest-within-grace",
  /** Fire the latest missed slot whatever its age: one catch-up run. */
  CatchUpOne = "catch-up-one",
}

/** How late a slot may fire under `FireLatestWithinGrace` when a schedule gives no `misfireGrace`: 15 minutes. */
export const DEFAULT_MISFIRE_GRACE = 15 * 60_000;
