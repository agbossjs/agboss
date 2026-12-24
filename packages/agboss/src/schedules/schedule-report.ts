import type { FrameworkLog } from "../infrastructure/logger.js";
import type { NoDueSlot } from "./schedule-calendar.js";
import { ScheduleSkipReason, type SkippedSlots } from "./schedule-plan.js";

/** What happened to a schedule's slots in one evaluation, told once it is committed (#1615): no slot is dropped unsaid. */
export interface ScheduleReport {
  readonly schedule: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly start: string;
  readonly fired?: { readonly slotAt: Date; readonly executionId: string } | undefined;
  readonly skipped: SkippedSlots;
  /** Set when no slot is to come. */
  readonly dormant?: NoDueSlot | undefined;
  readonly nextFireAt?: Date | undefined;
}

const WORDS: Readonly<Record<ScheduleSkipReason, string>> = {
  [ScheduleSkipReason.Misfire]: "too late for the misfire policy",
  [ScheduleSkipReason.Overlap]: "the previous execution was not over",
  [ScheduleSkipReason.NonWorking]: "outside working time",
  [ScheduleSkipReason.Paused]: "came due during the pause",
};

function toldSkips(log: FrameworkLog, { schedule, tenantId, skipped }: ScheduleReport): void {
  const counts = Object.values(ScheduleSkipReason).flatMap((reason) => {
    const count = skipped[reason] ?? 0;
    return count === 0 ? [] : [[reason, count] as const];
  });
  if (counts.length === 0) return;
  const text = counts.map(([reason, count]) => `${String(count)} ${WORDS[reason]}`).join(", ");
  // a slot lost to an outage is a problem of the system; the others are what the schedule's policies ask for
  log[skipped.misfire === undefined ? "info" : "warn"](
    "schedule.slots-skipped",
    `${schedule}: slots that start nothing: ${text}`,
    { tenantId, attributes: { schedule, ...Object.fromEntries(counts) } },
  );
}

/** Writes what is worth a line: the slots that started nothing, and a schedule with none to come. */
export function reported(log: FrameworkLog, report: ScheduleReport): void {
  toldSkips(log, report);
  const { schedule, tenantId, dormant, nextFireAt } = report;
  if (dormant === undefined) return;
  if (nextFireAt === undefined)
    log.warn("schedule.no-more-slots", `${schedule}: its cadence has no slot left`, { tenantId });
  else
    log.warn(
      "schedule.dormant-no-working-slot",
      `${schedule} is dormant: its calendar leaves no slot open until ${nextFireAt.toISOString()}, when it is looked at again`,
      { tenantId },
    );
}
