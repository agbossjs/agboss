import type { OpenedRoot } from "../app/enqueue-row.js";
import type { ScheduledRoots } from "../app/scheduled-root.js";
import {
  committed,
  committedFire,
  unchanged,
  type Evaluation,
  type ScheduleFiringParts,
} from "./schedule-evaluation.js";
import type { SchedulePlan } from "./schedule-plan.js";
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
  { declared, now, time }: Evaluation,
  roots: ScheduledRoots,
  { slotAt, isBufferedCatchUp, executionId }: SlotToFire,
): Promise<OpenedRoot> {
  const { meta } = declared;
  const tick = {
    scheduleName: meta.name,
    ...{ scheduledFor: slotAt, firedAt: now },
    ...{ timeZone: zoneOf(meta), isBufferedCatchUp },
  };
  const input = await time.run(() => declared.inputOf(tick));
  return roots.open({
    ...{ start: meta.start, input, tenant: meta.tenant, executionId },
    slotKey: slotKeyOf(parts.application, meta.name, slotAt),
  });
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
  const root = await openedFor(parts, evaluation, roots, slot);
  const { executionId } = root;
  const outcome = await parts.store.reserveFire(claim, { slotAt, executionId });
  if (outcome.kind === "reserved") {
    await queued(parts, evaluation, plan, { roots, root, slotAt });
    return;
  }
  await roots.drop(root);
  if (outcome.kind === "already-fired")
    await committedFire(parts, evaluation, plan, { slotAt, executionId: outcome.executionId });
  // paused or disabled meanwhile: whoever lifts that decides on the slot
  if (outcome.kind === "stopped") await parts.store.commitEvaluation(claim, unchanged(record));
}

async function queued(
  parts: ScheduleFiringParts,
  evaluation: Evaluation,
  plan: SchedulePlan,
  fire: { readonly roots: ScheduledRoots; readonly root: OpenedRoot; readonly slotAt: Date },
): Promise<void> {
  const { roots, root, slotAt } = fire;
  const outcome = await roots.enqueue(root);
  if (outcome.kind === "queued") {
    await committedFire(parts, evaluation, plan, { slotAt, executionId: outcome.executionId });
    return;
  }
  // the tree was erased under the evaluation: nothing of it will run, and the slot is not tried again
  await committed(parts, evaluation, plan, {
    givenUp: { slotAt, executionId: root.executionId },
    activeExecutionId: undefined,
  });
}
