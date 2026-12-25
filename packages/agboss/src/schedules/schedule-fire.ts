import type { OpenedRoot } from "../app/enqueue-row.js";
import type { ScheduledOpening, ScheduledRoots } from "../app/scheduled-root.js";
import {
  activeAfter,
  committed,
  committedFire,
  unchanged,
  withSkipped,
  type Evaluation,
  type ScheduleFiringParts,
} from "./schedule-evaluation.js";
import { storedNext } from "./schedule-next.js";
import { ScheduleSkipReason, type SchedulePlan } from "./schedule-plan.js";
import { zoneOf } from "./schedule-cadence.js";

/** The slot to fire; `executionId`: the one a reservation names already. */
export interface SlotToFire {
  readonly slotAt: Date;
  readonly isBufferedCatchUp: boolean;
  readonly executionId?: string | undefined;
}

/** The slot's key in the root queue: the application, the schedule, the slot's instant. */
export const slotKeyOf = (application: string, schedule: string, slotAt: Date): string =>
  `${application}:${schedule}:${String(slotAt.getTime())}`;

/** The slot's root with its input made, its id claimed and its budgets asked: nothing is reserved or queued yet. */
async function openedFor(
  parts: ScheduleFiringParts,
  { declared, claimedAt, claimedUntil: enqueueUntil, time }: Evaluation,
  roots: ScheduledRoots,
  { slotAt, isBufferedCatchUp, executionId }: SlotToFire,
): Promise<ScheduledOpening> {
  const { meta } = declared;
  const tick = {
    scheduleName: meta.name,
    ...{ scheduledFor: slotAt, firedAt: claimedAt },
    ...{ timeZone: zoneOf(meta), isBufferedCatchUp, isManual: false },
  };
  const input = await time.run(() => declared.inputOf(tick));
  return roots.open({
    ...{ start: meta.start, input, tenant: meta.tenant, executionId, enqueueUntil },
    slotKey: slotKeyOf(parts.application, meta.name, slotAt),
    isKeptSlot: isBufferedCatchUp,
  });
}

/** A slot whose root is opened. */
interface OpenedSlot {
  readonly roots: ScheduledRoots;
  readonly root: OpenedRoot;
  readonly slotAt: Date;
}

/** Opens the slot's root, reserves the slot under its id, queues it, commits (#1615). */
export async function firedSlot(
  parts: ScheduleFiringParts,
  evaluation: Evaluation,
  plan: SchedulePlan,
  slot: SlotToFire,
): Promise<void> {
  const { claim, record, declared } = evaluation;
  const { slotAt } = slot;
  const roots = await parts.roots.of(declared.workflow);
  const opening = await openedFor(parts, evaluation, roots, slot);
  if (opening.kind === "erased") {
    await erasedSlot(parts, evaluation, plan, { slotAt, executionId: opening.executionId });
    return;
  }
  if (opening.kind === "queued") {
    await committedFire(parts, evaluation, plan, { slotAt, executionId: opening.executionId });
    return;
  }
  const { root } = opening;
  const { executionId } = root;
  const opened = { roots, root, slotAt };
  // a buffered slot fires beside what else is due: the row still names that, and the next look counts it
  const { skipped, uncounted } = plan;
  const look = slot.isBufferedCatchUp ? {} : { skipped, uncounted, next: storedNext(plan) };
  const outcome = await parts.store.reserveFire(claim, { slotAt, executionId, ...look });
  if (outcome.kind === "reserved") {
    await queued(parts, evaluation, plan, opened);
    return;
  }
  // fired under this very id: it is no longer this call's own, and a closed id would refuse what still runs under it
  const isItsOwn = outcome.kind !== "already-fired" || outcome.executionId !== executionId;
  if (isItsOwn) await roots.drop(root);
  if (outcome.kind === "already-fired")
    await firedElsewhere(parts, evaluation, plan, opened, outcome.executionId);
  // paused or disabled meanwhile: whoever lifts that decides on the slot
  if (outcome.kind === "stopped") await parts.store.commitEvaluation(claim, unchanged(record));
}

async function queued(
  parts: ScheduleFiringParts,
  evaluation: Evaluation,
  plan: SchedulePlan,
  opened: OpenedSlot,
): Promise<void> {
  const { roots, root, slotAt } = opened;
  const { executionId } = root;
  const outcome = await roots.enqueue(root);
  if (outcome.kind === "queued")
    await committedFire(parts, evaluation, plan, { slotAt, executionId });
  else if (outcome.kind === "taken")
    await firedElsewhere(parts, evaluation, plan, opened, outcome.executionId);
  // the claim was over: the reservation names the slot, and the next claimer decides on it
  else if (outcome.kind === "late") return;
  else await erasedSlot(parts, evaluation, plan, { slotAt, executionId });
}

/** The tree of the slot's execution was erased: nothing of it will run, and the slot is not tried again. */
const erasedSlot = (
  parts: ScheduleFiringParts,
  evaluation: Evaluation,
  plan: SchedulePlan,
  slot: { readonly slotAt: Date; readonly executionId: string },
): Promise<boolean> =>
  committed(parts, evaluation, withSkipped(plan, ScheduleSkipReason.Erased), {
    givenUp: slot,
    resumed: resumedAfter(evaluation),
    activeExecutionId: activeAfter(evaluation),
  });

/** The lifted pause is read to its end unless only a reserved slot was looked at. */
const resumedAfter = ({ record }: Evaluation) =>
  record.reserved === undefined ? undefined : record.resumed;

/**
 * The slot was started by another root: `by`, or — `undefined` — one of the tenant the schedule belonged to, which is not named
 * and leaves nothing to wait for. This one, when it was reserved, is given up under the claim and cancelled: an instance that
 * stalled before its enqueue must start nothing once the queue has forgotten the other root.
 */
async function firedElsewhere(
  parts: ScheduleFiringParts,
  evaluation: Evaluation,
  plan: SchedulePlan,
  { roots, root, slotAt }: OpenedSlot,
  by: string | undefined,
): Promise<void> {
  const { tenantId, executionId } = root;
  let started = by;
  if (by !== executionId) {
    const outcome = await parts.store.giveUpReservation(evaluation.claim);
    if (outcome === "claim-lost") return;
    // nothing reserved: nobody else knows the id. Else it is there after all when its late enqueue came first
    if (outcome === "given-up" && (await roots.giveUp({ tenantId, executionId })) === "queued")
      started = executionId;
  }
  if (started !== undefined) {
    await committedFire(parts, evaluation, plan, { slotAt, executionId: started });
    return;
  }
  await committed(parts, evaluation, withSkipped(plan, ScheduleSkipReason.Dropped), {
    givenUp: { slotAt, executionId },
    resumed: resumedAfter(evaluation),
    activeExecutionId: activeAfter(evaluation),
  });
}
