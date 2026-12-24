import type { ReservedFire } from "../infrastructure/schedule.repository.js";
import {
  activeAfter,
  committed,
  committedFire,
  type Evaluation,
  type ScheduleFiringParts,
} from "./schedule-evaluation.js";
import { firedSlot } from "./schedule-fire.js";
import {
  isInTime,
  planPastReserved,
  ScheduleSkipReason,
  type SchedulePlan,
  type SkippedSlots,
} from "./schedule-plan.js";
import { ScheduleCalendarPolicy } from "./schedule-policies.js";

const withSkipped = (plan: SchedulePlan, reason: ScheduleSkipReason): SchedulePlan => ({
  ...plan,
  skipped: { ...plan.skipped, [reason]: (plan.skipped[reason] ?? 0) + 1 } satisfies SkippedSlots,
});

/** Why a reserved slot may not fire any more; `undefined` while it may. */
async function latenessOf(
  { plan, record }: Evaluation,
  slotAt: number,
  isBufferedCatchUp: boolean,
): Promise<ScheduleSkipReason | undefined> {
  const { calendar, policy } = plan.options;
  const defers = policy === ScheduleCalendarPolicy.NextWorkingInstant;
  const dueAt = defers && calendar !== undefined ? await calendar.nextWorkingAt(slotAt) : slotAt;
  const { resumed } = record;
  if (resumed?.catchesUp === false && dueAt <= resumed.at.getTime())
    return ScheduleSkipReason.Paused;
  return isBufferedCatchUp || isInTime(plan, dueAt) ? undefined : ScheduleSkipReason.Misfire;
}

/** A fire an instance that died, or lost an answer, left reserved (#1615): it was queued, or it is finished, or given up. */
export async function settledReservation(
  parts: ScheduleFiringParts,
  evaluation: Evaluation,
  reserved: ReservedFire,
): Promise<void> {
  const { record } = evaluation;
  const { slotAt, executionId } = reserved;
  const plan = await planPastReserved(evaluation.plan, slotAt.getTime());
  if (await parts.roots.isThere({ tenantId: record.tenantId, executionId })) {
    await committedFire(parts, evaluation, plan, reserved);
    return;
  }
  const isBufferedCatchUp = record.bufferedSlotAt?.getTime() === slotAt.getTime();
  const late = await latenessOf(evaluation, slotAt.getTime(), isBufferedCatchUp);
  if (late === undefined)
    await firedSlot(parts, evaluation, plan, { slotAt, isBufferedCatchUp, executionId });
  else await givenUp(parts, evaluation, plan, { reserved, late });
}

/** The execution cancelled first, then the slot given up: a late enqueue of the instance that reserved it starts nothing. */
async function givenUp(
  parts: ScheduleFiringParts,
  evaluation: Evaluation,
  plan: SchedulePlan,
  { reserved, late }: { readonly reserved: ReservedFire; readonly late: ScheduleSkipReason },
): Promise<void> {
  const { record, declared } = evaluation;
  const root = { tenantId: record.tenantId, executionId: reserved.executionId };
  const roots = await parts.roots.of(declared.workflow);
  if ((await roots.giveUp(root)) === "queued") {
    await committedFire(parts, evaluation, plan, reserved);
    return;
  }
  const isWritten = await committed(parts, evaluation, withSkipped(plan, late), {
    givenUp: reserved,
    resumed: record.resumed,
    activeExecutionId: activeAfter(evaluation),
  });
  if (isWritten)
    parts.log.warn(
      "schedule.reservation-given-up",
      `${record.schedule}: its slot ${reserved.slotAt.toISOString()} was reserved by an instance that never queued it, and is too late now (${late}): its execution was cancelled before it began`,
      root,
    );
}
