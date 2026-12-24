import type { ScheduleRecord } from "../../../src/infrastructure/schedule.repository.js";
import { everySlots } from "../../../src/schedules/interval-slots.js";
import type { NextDueOptions } from "../../../src/schedules/schedule-calendar.js";
import {
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../../../src/schedules/schedule-policies.js";
import { days, minutes } from "../../../src/units/index.js";

/** What the tests of a schedule's plan (#1615) start from: a row, a declaration, one slot a minute. */

export const MINUTE = minutes(1);

/** The instant `minute` minutes into 1970: slots sit on whole ones. */
export const at = (minute: number): Date => new Date(Math.round(minute * MINUTE));

export const recordOf = (row: Partial<ScheduleRecord> = {}): ScheduleRecord => ({
  ...{ application: "shop", schedule: "sync-schedule", tenantId: "default" },
  ...{ workflow: "sync-workflow", start: "sync-start", cadence: "", timeZone: "UTC" },
  ...{ overlapPolicy: ScheduleOverlapPolicy.Skip, isEnabled: true, isPaused: false },
  ...row,
});

export const PLAN_META = {
  misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
  misfireGrace: minutes(15),
  overlapPolicy: ScheduleOverlapPolicy.Skip,
  calendarSearchWindow: days(365),
};

export const EVERY_MINUTE: NextDueOptions = {
  slots: everySlots(MINUTE),
  policy: ScheduleCalendarPolicy.Skip,
};
