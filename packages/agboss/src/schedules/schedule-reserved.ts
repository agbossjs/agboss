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
import { ScheduleCalendarPolicy, ScheduleOverlapPolicy } from "./schedule-policies.js";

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
 * while it may; or it is given up, and `BufferOne` keeps its slot for the end of a run an operator started meanwhile. `evaluation`: none when the build no longer declares the schedule.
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
  if (!reserved.isGivenUp && (await parts.roots.isThere(reserved))) {
    await committedFire(parts, claimed, plan, reserved);
    return;
  }
  if (!reserved.isGivenUp && isHeldByPause(record, reserved)) {
    await parts.store.holdReservation(claimed.claim);
    return;
  }
  await firedOrGivenUp(parts, claimed, evaluation, plan, reserved);
}

/**
 * Nothing of the reserved slot is in the queue: the schedule fires it while it may, else it is given up. The active run was looked
 * at under this claim, and naming another one ends the claim (`nameActive`): `reserveFire` is refused then, so a slot is never
 * decided on beside a run the look did not see.
 */
async function firedOrGivenUp(
  parts: ScheduleFiringParts,
  claimed: ClaimedSchedule,
  evaluation: Evaluation | undefined,
  plan: SchedulePlan,
  reserved: OpenReservation,
): Promise<void> {
  const { slotAt, executionId } = reserved;
  if (reserved.isGivenUp) {
    // decided by a claimer that did not get to the end of it: whatever the schedule is now, its execution never fires, and the
    // slot is not kept again — whoever gave it up may have kept it already, and that one may run by now
    const late = ScheduleSkipReason.Dropped;
    await givenUp(parts, claimed, evaluation, plan, { reserved, late, isKept: false });
    return;
  }
  const at = slotAt.getTime();
  const isBufferedCatchUp = claimed.record.bufferedSlotAt?.getTime() === at;
  const firing = firingOf(evaluation, reserved);
  const late =
    firing === undefined
      ? ScheduleSkipReason.Dropped
      : await latenessOf(firing, at, isBufferedCatchUp);
  const inTime = late === undefined ? firing : undefined;
  if (inTime?.plan.isActive === false) {
    await firedSlot(parts, inTime, plan, { slotAt, isBufferedCatchUp, executionId });
    return;
  }
  await givenUp(parts, claimed, evaluation, plan, {
    reserved,
    late: late ?? ScheduleSkipReason.Overlap,
    isKept: inTime !== undefined && isBuffering(inTime, plan),
  });
}

/** Whether the slot waits for the end of the active run; a newer one that waits already goes before it. */
const isBuffering = (
  { declared, plan: { isActive } }: Evaluation,
  { bufferedSlotAt }: SchedulePlan,
): boolean =>
  isActive &&
  declared.meta.overlapPolicy === ScheduleOverlapPolicy.BufferOne &&
  bufferedSlotAt === undefined;

/** How a reserved slot is given up. */
interface GivingUp {
  readonly reserved: OpenReservation;
  readonly late: ScheduleSkipReason;
  /** Only its execution is given up: the slot is the buffered one from now on, and fires under another. */
  readonly isKept: boolean;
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
  { reserved, late: why, isKept }: GivingUp,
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
  const settled = {
    givenUp: { slotAt, executionId },
    activeExecutionId:
      evaluation === undefined ? record.activeExecutionId : activeAfter(evaluation),
  };
  if (isKept && outcome === "given-up") {
    // the look that reserved it was past a pause lifted without a catch-up, which would drop a buffered slot too
    const resumed = record.resumed?.catchesUp === true ? record.resumed : undefined;
    const kept = { ...plan, bufferedSlotAt: slotAt.getTime() };
    await committed(parts, claimed, kept, { ...settled, resumed });
    return;
  }
  const late = outcome === "erased" ? ScheduleSkipReason.Erased : why;
  const { resumed } = record;
  const isWritten = await committed(parts, claimed, withSkipped(plan, late), {
    ...settled,
    resumed,
  });
  if (isWritten)
    parts.log.warn(
      "schedule.reservation-given-up",
      `${record.schedule}: its slot ${slotAt.toISOString()} was reserved and never written down as fired, and does not fire any more (${late}): nothing starts its execution`,
      { tenantId, executionId },
    );
}
