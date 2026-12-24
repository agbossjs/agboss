import type { ClaimedSchedule, OpenReservation } from "../infrastructure/schedule.repository.js";
import {
  activeAfter,
  committed,
  committedFire,
  withSkipped,
  type Evaluation,
  type ScheduleFiringParts,
} from "./schedule-evaluation.js";
import { firedSlot } from "./schedule-fire.js";
import { planPastReserved } from "./schedule-past-reserved.js";
import { isInTime, isSlotOf, ScheduleSkipReason, type SchedulePlan } from "./schedule-plan.js";
import { ScheduleCalendarPolicy } from "./schedule-policies.js";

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

/** The evaluation that may still fire the reserved slot: the schedule runs, for the same tenant, and has the slot. */
function firingOf(
  evaluation: Evaluation | undefined,
  { slotAt, tenantId }: OpenReservation,
): Evaluation | undefined {
  if (evaluation === undefined) return undefined;
  const { record, plan } = evaluation;
  const isKept = record.isEnabled && record.tenantId === tenantId;
  return isKept && isSlotOf(plan.options.slots, slotAt.getTime()) ? evaluation : undefined;
}

/** Whether an operator's pause is all that keeps the slot from being decided on. */
const isHeldByPause = (
  { isEnabled, isPaused, tenantId }: ClaimedSchedule["record"],
  reserved: OpenReservation,
): boolean => isPaused && isEnabled && tenantId === reserved.tenantId;

/**
 * A fire an instance that died, or lost an answer, left reserved (#1615), whatever became of the schedule since. Its root is in
 * the queue: it is written down. Else the pause that came meanwhile keeps it for whoever lifts it; the schedule fires it
 * while it may; or it is given up. `evaluation`: none when the build no longer declares the schedule.
 */
export async function settledReservation(
  parts: ScheduleFiringParts,
  claimed: ClaimedSchedule,
  evaluation: Evaluation | undefined,
  reserved: OpenReservation,
): Promise<void> {
  const { record, claimedAt } = claimed;
  const options = record.isEnabled ? evaluation?.plan.options : undefined;
  const plan = await planPastReserved(record, reserved, options, claimedAt.getTime());
  if (reserved.isGivenUp) {
    // decided by a claimer that did not get to the end of it: whatever the schedule is now, its execution never fires
    await givenUp(parts, claimed, evaluation, plan, { reserved, late: ScheduleSkipReason.Dropped });
    return;
  }
  if (await parts.roots.isThere(reserved)) {
    await committedFire(parts, claimed, plan, reserved);
    return;
  }
  if (isHeldByPause(record, reserved)) {
    await parts.store.holdReservation(claimed.claim);
    return;
  }
  await firedOrGivenUp(parts, claimed, evaluation, plan, reserved);
}

/** Nothing of the reserved slot is in the queue: the schedule fires it while it may, else it is given up. */
async function firedOrGivenUp(
  parts: ScheduleFiringParts,
  claimed: ClaimedSchedule,
  evaluation: Evaluation | undefined,
  plan: SchedulePlan,
  reserved: OpenReservation,
): Promise<void> {
  const { slotAt, executionId } = reserved;
  const at = slotAt.getTime();
  const isBufferedCatchUp = claimed.record.bufferedSlotAt?.getTime() === at;
  const firing = firingOf(evaluation, reserved);
  const late =
    firing === undefined
      ? ScheduleSkipReason.Dropped
      : await latenessOf(firing, at, isBufferedCatchUp);
  if (firing !== undefined && late === undefined)
    await firedSlot(parts, firing, plan, { slotAt, isBufferedCatchUp, executionId });
  else
    await givenUp(parts, claimed, evaluation, plan, {
      reserved,
      late: late ?? ScheduleSkipReason.Dropped,
    });
}

/**
 * The decision written under the claim, the execution cancelled, then the slot given up. In this order: the cancel asks nobody,
 * so a claimer that lost its claim — and with it the right to decide — must not get to it; and a late enqueue of the instance
 * that reserved the slot starts nothing.
 */
async function givenUp(
  parts: ScheduleFiringParts,
  claimed: ClaimedSchedule,
  evaluation: Evaluation | undefined,
  plan: SchedulePlan,
  {
    reserved,
    late: why,
  }: { readonly reserved: OpenReservation; readonly late: ScheduleSkipReason },
): Promise<void> {
  const { record } = claimed;
  const { tenantId, executionId, slotAt } = reserved;
  if ((await parts.store.giveUpReservation(claimed.claim)) !== "given-up") return;
  const roots = await parts.roots.of(record.workflow);
  const outcome = await roots.giveUp({ tenantId, executionId });
  if (outcome === "queued") {
    await committedFire(parts, claimed, plan, reserved);
    return;
  }
  const late = outcome === "erased" ? ScheduleSkipReason.Erased : why;
  const isWritten = await committed(parts, claimed, withSkipped(plan, late), {
    givenUp: { slotAt, executionId },
    resumed: record.resumed,
    activeExecutionId:
      evaluation === undefined ? record.activeExecutionId : activeAfter(evaluation),
  });
  if (isWritten)
    parts.log.warn(
      "schedule.reservation-given-up",
      `${record.schedule}: its slot ${slotAt.toISOString()} was reserved and never written down as fired, and does not fire any more (${late}): nothing starts its execution`,
      { tenantId, executionId },
    );
}
