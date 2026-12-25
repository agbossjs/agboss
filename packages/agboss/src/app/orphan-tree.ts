import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import type { Turn } from "../turns/index.js";
import { rootTakeOf } from "./execution-leases.js";
import { endOfRecord } from "./tree-end-pauses.js";
import { forgetTree, treeOf, type TreeEndParts } from "./tree-ends.js";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../infrastructure/execution-record.repository.js";
import { HELD_STOP_KEY } from "./interrupt-requests.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { CancelParts } from "./cancel-requests.js";
import {
  wakeAnsweredOf,
  wakeParkedOf,
  type WakeAnswered,
  type WakeParked,
} from "./answered-wake.js";

/**
 * Finishing the end of a tree whose instance died in the middle of it (#939, #910 I13): under the
 * tree's lease — a live holder ends its own tree, never raced — the whole idempotent `forgetTree`
 * (its keys, its queued children, its branch errors, its pauses), on the cause its root's ended
 * record gives. `false` when the lease is held elsewhere (left to a later look); `true` when done.
 */
export type CloseOrphanTree = (record: Turn) => Promise<boolean>;

/** The status of a root that rests (a record's status is text: it may be compared with this). */
const PAUSED: string = ExecutionRecordStatus.Paused;

/** What a workflow's app needs to finish a tree's end. */
export type OrphanTreeParts = TreeEndParts & CancelParts;

const closeOrphanTreeOf =
  (parts: OrphanTreeParts): CloseOrphanTree =>
  async (record) => {
    const { runId, threadId, tenantId } = record;
    if (runId === null) return false;
    const startedVersion = record.configVersion ?? parts.deps.config.version;
    const state = { runId, threadId, tenantId, startedVersion };
    // a tree resting with a cancel nobody finished (#1152): ended as `app.cancel` ends it
    if (record.status === PAUSED) {
      // loaded on the first resting root, as the cancel code is on a first cancel
      const { endRestingCancelled } = await lazyLoad(import("./cancel-resting.js"));
      return await endRestingCancelled(parts, { ...state, turnId: record.id });
    }
    const take = rootTakeOf(parts.deps.pause, state, LeaseTakeoverReason.Recovered);
    const lease = await parts.leases.tryHold(treeOf(state), take);
    if (lease === undefined) return false;
    try {
      await forgetTree(parts, state, endOfRecord(record));
      return true;
    } finally {
      await lease.release();
    }
  };

/**
 * Ends a held tree that a stop was asked of and nobody ended (#1763): asked on an instance that takes no lease, or cut off
 * after its request. It may have no open pause, so the look at the parked trees is what finds it. `true` when it ended it.
 */
async function endedWhileHeld(parts: OrphanTreeParts, record: Turn): Promise<boolean> {
  const { runId, threadId, tenantId } = record;
  if (runId === null || record.status !== PAUSED) return false;
  const tree = { tenantId, rootExecutionId: runId };
  const isKept = (await parts.trees.findByIdInTree(tree, HELD_STOP_KEY)) !== undefined;
  if (!isKept && (await parts.leases.markedOf(tree)).isHeldStop !== true) return false;
  const startedVersion = record.configVersion ?? parts.deps.config.version;
  const { endRestingCancelled } = await lazyLoad(import("./cancel-resting.js"));
  return endRestingCancelled(parts, {
    runId,
    threadId,
    tenantId,
    startedVersion,
    turnId: record.id,
  });
}

/** What the sweep's look at a workflow's open pauses does with its trees (#939, #1152, #1187). */
export interface OrphanEnds {
  /** Finishes the end of one of its trees an instance died in (the orphan look, #939). */
  readonly closeOrphan: CloseOrphanTree;
  /** Marks `running` one of its `paused` roots beside an untaken answer (the same look, #1187). */
  readonly wakeAnswered: WakeAnswered;
  /** Marks `running` one of its `paused` roots an `app.unpause` died on (the parked look, #1341c). */
  readonly wakeParked: WakeParked;
}

export const orphanEndsOf = (
  parts: OrphanTreeParts,
  records: Pick<ExecutionRecordRepository, "statusHistory">,
): OrphanEnds => ({
  closeOrphan: closeOrphanTreeOf(parts),
  wakeAnswered: wakeAnsweredOf(parts),
  wakeParked: async (record) =>
    (await endedWhileHeld(parts, record)) || (await wakeParkedOf(parts, records)(record)),
});
