import { ScheduleMisfirePolicy } from "../schedules/schedule-policies.js";
import { durationLabel } from "../units/duration-label.js";
import { minutes } from "../units/index.js";
import type { AssemblyWarning, WarningSources } from "./start-log.js";

/** The shortest `misfireGrace` a cold start fits in. */
const COLD_START = minutes(2);

/**
 * `[schedule.misfire-grace-too-short-for-scale-to-zero]` (#1615): on an application that scales to zero a due slot waits
 * for an instance to be woken, and one that is later than its grace is dropped. Of the enabled schedules whose policy
 * reads the grace.
 */
export const coldStartGraceWarnings = ({
  schedules = [],
  deployment,
  componentOptions,
}: WarningSources): readonly AssemblyWarning[] =>
  deployment?.scaleToZero !== true
    ? []
    : schedules
        .flatMap((cls) => componentOptions.scheduleMetaOf(cls) ?? [])
        .filter(
          (meta) =>
            meta.enabled &&
            meta.misfirePolicy === ScheduleMisfirePolicy.FireLatestWithinGrace &&
            meta.misfireGrace < COLD_START,
        )
        .map((meta) => ({
          code: "schedule.misfire-grace-too-short-for-scale-to-zero",
          message: `${meta.name}: misfireGrace is ${durationLabel(meta.misfireGrace)} on an application that scales to zero — an instance takes up to ${durationLabel(COLD_START)} to wake, and a slot later than its grace is dropped; raise it, or use ScheduleMisfirePolicy.CatchUpOne`,
        }));
