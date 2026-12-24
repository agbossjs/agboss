import type { ScheduleRecord } from "../../../src/infrastructure/schedule.repository.js";
import { everySlots } from "../../../src/schedules/interval-slots.js";
import type { NextDueOptions } from "../../../src/schedules/schedule-calendar.js";
import {
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../../../src/schedules/schedule-policies.js";
import { minutes } from "../../../src/units/index.js";

/** What the tests of a schedule's plan (#1615) start from: a row, a declaration, one slot a minute. */

export const MINUTE = minutes(1);

/** The instant `minute` minutes into 1970: slots sit on whole ones. */
export const at = (minute: number): Date => new Date(Math.round(minute * MINUTE));

/** The row's next slot at `at(minute)`, deferred by its calendar to `at(deferredTo)`. */
export const dueAt = (
  minute: number,
  deferredTo = minute,
): { readonly nextFireAt: Date; readonly nextSlotAt: Date } => ({
  nextFireAt: at(deferredTo),
  nextSlotAt: at(minute),
});

export const recordOf = (row: Partial<ScheduleRecord> = {}): ScheduleRecord => ({
  ...{ application: "shop", schedule: "sync-schedule", tenantId: "default" },
  ...{
    workflow: "sync-workflow",
    start: "sync-start",
    cadence: "",
    timeZone: "UTC",
    calendar: "none",
  },
  ...{ overlapPolicy: ScheduleOverlapPolicy.Skip, isEnabled: true, isPaused: false },
  ...row,
});

export const PLAN_META = {
  misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
  misfireGrace: minutes(15),
  overlapPolicy: ScheduleOverlapPolicy.Skip,
};

export const EVERY_MINUTE: NextDueOptions = {
  slots: everySlots(MINUTE),
  policy: ScheduleCalendarPolicy.Skip,
};
