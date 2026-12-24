import type { Milliseconds } from "../units/index.js";
import type { ScheduleMeta } from "./schedule.decorator.js";
import type {
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "./schedule-policies.js";

/** What a profile changes of one `@Schedule`, by its `name` (`schedules: { "nightly-schedule": { enabled: false } }`). */
export interface ScheduleOverlay {
  readonly enabled?: boolean | undefined;
  /** A cron in place of the declared cadence, an interval included. */
  readonly cron?: string | undefined;
  /** An interval in place of the declared cadence, a cron included. */
  readonly every?: Milliseconds | undefined;
  readonly timeZone?: string | undefined;
  readonly whenNonWorking?: ScheduleCalendarPolicy | undefined;
  readonly calendarSearchWindow?: Milliseconds | undefined;
  readonly maxCalendarProbes?: number | undefined;
  readonly overlapPolicy?: ScheduleOverlapPolicy | undefined;
  readonly misfirePolicy?: ScheduleMisfirePolicy | undefined;
  readonly misfireGrace?: Milliseconds | undefined;
  readonly timeout?: Milliseconds | undefined;
}

/** `under` with `over` on top: the later one's cadence replaces the earlier one's whole, so the two never meet. */
export function withScheduleOverlay<TUnder extends ScheduleMeta | ScheduleOverlay>(
  under: TUnder,
  over: ScheduleOverlay | undefined,
): TUnder {
  if (over === undefined) return under;
  const replaced =
    over.cron !== undefined ? "every" : over.every !== undefined ? "cron" : undefined;
  return { ...under, ...over, ...(replaced === undefined ? {} : { [replaced]: undefined }) };
}
