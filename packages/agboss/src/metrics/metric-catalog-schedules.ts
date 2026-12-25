import { counter, gauge, type MetricSpec } from "./metric-spec.js";

/** The metrics of the schedules (#1615): what is due in the cluster, what this instance started and what it passed over. */
export const SCHEDULE_METRICS = {
  schedulesDue: gauge(
    "agboss.cluster.schedules.due",
    "{schedule}",
    "Schedules that need a worker now, over the whole application: a slot has come and nobody has finished it yet, one being evaluated included; a slot that waits for an execution a worker runs is not counted (aggregate with max)",
  ),
  schedulesFired: counter(
    "agboss.instance.schedules.fired",
    "{execution}",
    "Slots of a schedule whose execution this instance queued, by schedule, workflow and start; an execution of app.triggerScheduleNow is of no slot and not counted",
    ["schedule", "workflow", "start"],
  ),
  schedulesSkipped: counter(
    "agboss.instance.schedules.skipped",
    "{slot}",
    "Slots this instance found that start nothing, by schedule and reason (overlap, non-working, misfire, paused, dropped, erased); slots whose number is not known are only in the log",
    ["schedule", "reason"],
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
