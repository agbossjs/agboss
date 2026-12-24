import type { FrameworkLog } from "../infrastructure/logger.js";
import type { UncountedSlots } from "../infrastructure/schedule.repository.js";
import type { Milliseconds } from "../units/index.js";
import { durationLabel } from "../units/duration-label.js";
import type { NoDueSlot } from "./schedule-calendar.js";
import { ScheduleSkipReason, type SkippedSlots } from "./schedule-plan.js";

/** A schedule that no slot is to come of: how it is told. */
export interface DormantSchedule {
  readonly schedule: string;
  readonly tenantId: string;
  readonly dormant: NoDueSlot;
  /** Its `calendarSearchWindow`. */
  readonly window: Milliseconds | undefined;
}

/** What happened to a schedule's slots in one evaluation, told once it is committed (#1615): no slot is dropped unsaid. */
export interface ScheduleReport {
  readonly schedule: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly start: string;
  readonly fired?: { readonly slotAt: Date; readonly executionId: string } | undefined;
  readonly skipped: SkippedSlots;
  /** Slots that started nothing, and how many nobody can say. */
  readonly uncounted?: UncountedSlots | undefined;
  /** Set when no slot is to come. */
  readonly dormant?: NoDueSlot | undefined;
  readonly window: Milliseconds | undefined;
  readonly nextFireAt?: Date | undefined;
}

const WORDS: Readonly<Record<ScheduleSkipReason, string>> = {
  [ScheduleSkipReason.Misfire]: "too late for the misfire policy",
  [ScheduleSkipReason.Overlap]: "the previous execution was not over",
  [ScheduleSkipReason.NonWorking]: "outside working time",
  [ScheduleSkipReason.Paused]: "came due during the pause",
  [ScheduleSkipReason.Dropped]: "the schedule was disabled, moved or given other slots",
  [ScheduleSkipReason.Erased]: "the data of its execution was erased",
};

/** A slot lost to an outage is a problem of the system; the others are what the policies, an operator or a deployment ask for. */
const levelOf = ({ misfire }: SkippedSlots): "info" | "warn" =>
  misfire === undefined ? "info" : "warn";

function toldSkips(log: FrameworkLog, { schedule, tenantId, skipped }: ScheduleReport): void {
  const counts = Object.values(ScheduleSkipReason).flatMap((reason) => {
    const count = skipped[reason] ?? 0;
    return count === 0 ? [] : [[reason, count] as const];
  });
  if (counts.length === 0) return;
  const text = counts.map(([reason, count]) => `${String(count)} ${WORDS[reason]}`).join(", ");
  log[levelOf(skipped)](
    "schedule.slots-skipped",
    `${schedule}: slots that start nothing: ${text}`,
    { tenantId, attributes: { schedule, ...Object.fromEntries(counts) } },
  );
}

function toldUncounted(log: FrameworkLog, { schedule, tenantId, uncounted }: ScheduleReport): void {
  if (uncounted === undefined) return;
  const { from, until, cadence } = uncounted;
  log.warn(
    "schedule.slots-skipped",
    `${schedule}: its slots after ${from.toISOString()} up to ${until.toISOString()} start nothing: they are of a cadence this build cannot read (${cadence}), so how many is not known`,
    { tenantId, attributes: { schedule } },
  );
}

/** Why it is parked; the window is named when that is what ended the search. */
function dormancyOf({ dormant, window }: DormantSchedule): string {
  if (dormant.none === "calendar-goes-back")
    return `its calendar answered an instant before ${new Date(dormant.checkedUntil ?? 0).toISOString()}, the slot it was asked about`;
  const span = window === undefined ? "its search window" : durationLabel(window);
  return `its calendar leaves no slot open within ${span} (calendarSearchWindow) of the next one`;
}

/** The one line of a schedule that is parked: it is not looked at again by itself. */
export function toldDormant(log: FrameworkLog, parked: DormantSchedule): void {
  const { schedule, tenantId, dormant } = parked;
  if (dormant.none === "no-raw-slot")
    log.warn("schedule.no-more-slots", `${schedule}: its cadence has no slot left`, { tenantId });
  else
    log.warn(
      "schedule.dormant-no-working-slot",
      `${schedule} is dormant: ${dormancyOf(parked)} — it is looked at again after a change of the schedule or of its calendar, or a resume`,
      { tenantId },
    );
}

/** Writes what is worth a line: the slots that started nothing, and a schedule with none to come. */
export function reported(log: FrameworkLog, report: ScheduleReport): void {
  toldSkips(log, report);
  toldUncounted(log, report);
  const { schedule, tenantId, dormant, window } = report;
  if (dormant !== undefined) toldDormant(log, { schedule, tenantId, dormant, window });
}
