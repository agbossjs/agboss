import { days, minutes, ms, seconds, type Milliseconds } from "../units/index.js";

/** What a schedule may choose (#1615): the policies of `@Schedule`, and the bounds it has when it gives none. */

/** How late a slot may fire under `FireLatestWithinGrace`: long enough for a cold start of an application at zero. */
export const DEFAULT_MISFIRE_GRACE: Milliseconds = minutes(15);
/** How far past its first raw slot a working one is looked for: a leap year, so that a yearly slot has its next one in it. */
export const DEFAULT_CALENDAR_SEARCH_WINDOW: Milliseconds = days(366);
/** How often one evaluation asks the calendar; a search that needs more goes on at the next evaluation. */
export const DEFAULT_MAX_CALENDAR_PROBES = 1_000;
/** How long one evaluation — the calendar and `buildInput` — may take. */
export const DEFAULT_SCHEDULE_TIMEOUT: Milliseconds = seconds(15);
/** What a claim outlasts the schedule's own `timeout` by: the store's part of an evaluation. */
export const CLAIM_MARGIN: Milliseconds = seconds(15);

/** How long a claim holds; `timeout`: none of a schedule the build does not declare, whose reserved fire it only settles. */
export const claimHoldOf = (timeout: Milliseconds | undefined): Milliseconds =>
  ms((timeout ?? 0) + CLAIM_MARGIN);

/** What a schedule does with a slot that comes due while its previous execution is not over. */
export enum ScheduleOverlapPolicy {
  /** The slot is dropped. The default. */
  Skip = "skip",
  /** One slot is kept — the latest — and fires once the active execution is over. */
  BufferOne = "buffer-one",
  /** Every slot starts an execution of its own. */
  AllowParallel = "allow-parallel",
}

/** What a schedule does with a slot that falls outside working time. */
export enum ScheduleCalendarPolicy {
  /** The slot is dropped. The default. */
  Skip = "skip",
  /** The slot waits for the next working instant, unless the next slot comes first or together. */
  NextWorkingInstant = "next-working-instant",
}

/** What a schedule does with a slot it was too late for. */
export enum ScheduleMisfirePolicy {
  /** Fire the latest missed slot if it is within the grace; drop the others. The default. */
  FireLatestWithinGrace = "fire-latest-within-grace",
  /** Fire the latest missed slot whatever its age: one catch-up run. */
  CatchUpOne = "catch-up-one",
}
