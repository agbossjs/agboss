import type { Meter } from "@opentelemetry/api";
import { ScheduleSkipReason } from "../schedules/schedule-plan.js";
import type { ScheduleReport } from "../schedules/schedule-report.js";
import { METRICS } from "./metric-catalog.js";
import { counterOf } from "./metrics-observer.js";

/** Where the slots of the schedules are counted (#1615): each number the log tells is one the metrics tell. */
export interface ScheduleMeters {
  /** One evaluation, told once it is committed. */
  readonly onReport: (report: Pick<ScheduleReport, ScheduleCounts>) => void;
  /** Slots a declaration dropped. */
  readonly onDropped: (schedule: string, count: number) => void;
}

type ScheduleCounts = "schedule" | "workflow" | "start" | "fired" | "skipped";

/** What an instance with a meter provider has of them. */
export interface ScheduleMetered {
  readonly scheduleMeters?: ScheduleMeters | undefined;
}

export function scheduleMetersOn(meter: Meter): ScheduleMeters {
  const fired = counterOf(meter, METRICS.schedulesFired);
  const skipped = counterOf(meter, METRICS.schedulesSkipped);
  return {
    onReport: (report) => {
      const { schedule, workflow, start } = report;
      if (report.fired !== undefined) fired.add(1, { schedule, workflow, start });
      for (const reason of Object.values(ScheduleSkipReason)) {
        const count = report.skipped[reason] ?? 0;
        if (count > 0) skipped.add(count, { schedule, reason });
      }
    },
    onDropped: (schedule, count) => {
      skipped.add(count, { schedule, reason: ScheduleSkipReason.Dropped });
    },
  };
}
