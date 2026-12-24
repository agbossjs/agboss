import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type {
  ClaimedSchedule,
  ScheduleBuild,
  ScheduleRepository,
} from "../infrastructure/schedule.repository.js";
import { seconds, waitUntilOf, type Milliseconds } from "../units/index.js";

/**
 * The scheduler of one instance (#1615): every few seconds it brings the store's rows in line with its build and evaluates
 * the schedules that are due. Many of them due at one instant are taken a few at a time, the longest due first, by every
 * instance that is up, so neither a project's calendars nor the store see them all at once; what they start waits in the
 * root queue like any other root. It is a loop of its own: a calendar that hangs delays no lease, no pause and no other
 * schedule.
 */

/** How often it looks: what a slot may be late by when nothing else holds it. */
export const SCHEDULES_EVERY: Milliseconds = seconds(5);
/** How many schedules one instance evaluates at once. */
export const SCHEDULES_AT_ONCE = 8;
/** What a claim outlasts the schedule's own `timeout` by: the store's part of an evaluation. */
export const CLAIM_MARGIN: Milliseconds = seconds(15);
