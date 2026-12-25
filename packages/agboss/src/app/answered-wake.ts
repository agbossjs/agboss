import { isExternallyPaused } from "./external-pause.js";
import { isFrozenAtRest } from "./held-undo.js";
import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../infrastructure/execution-record.repository.js";
import type { Turn } from "../turns/index.js";
import { rootTakeOf, type HeldExecutionLease } from "./execution-leases.js";
import { treesReadBy } from "./recent-ids.js";
import { heldUnread } from "./takeover-hold.js";
import { closeLeftAnswers } from "./left-answers.js";
import { runningOutcome } from "../run/execute.js";
import { treeResumeNow, type TreeRun } from "./tree-resume.js";
import type { TreeState } from "./tree-move-types.js";
import type { AppDeps } from "./app-deps.js";
import { PauseStatus } from "../infrastructure/pause-record.js";
import { StatusTrigger, ThreadStatus, type ThreadStatusTransition } from "../turns/index.js";
import { hasTreeCutShort } from "../flow/runtime/answered-interrupts.js";
import { readingGraphOf } from "../run/run-budgets.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts } from "./tree-move-types.js";

/**
 * A `paused` root beside an answer no pass took (#1187): its holder's drain rested (its pass wrote
 * `paused`) and died before it marked the record `running` again to take an answer recorded
 * meanwhile, and the resume that recorded it is gone too. No `running` record, so no recovery; no
 * pending pause, so no resume. The sweep's look at the open pauses finds it: under the tree's lease —
 * nothing moves the tree while it is held, a holder's rest and a late mark included (#1179) — it
 * checks that a waiting interrupt still has its answer recorded and untaken (`treeResumeNow`: a
 * `Resolved` pause of a withdrawn branch beside a pending one is no answer to take, and never wakes
 * the tree, and is closed here, `left-answers.ts`) and marks the record `running` from the record itself (a compare-and-set from `paused`) — a holder that died between its
 * rest and keeping its paused run leaves none to read — the work recovery continues in the same
 * sweep (under its own take of the lease: the answer taken once). `true` when it marked it; `false`
 * when the lease is held (its holder takes the answer), the record is not `paused`, or nothing is
 * left to take.
 */
export type WakeAnswered = (record: Turn) => Promise<boolean>;

/** The status of a root that rests (a record's status is text: it may be compared with this). */
const RESTING: string = ExecutionRecordStatus.Paused;

const stateOf = (deps: AppDeps, record: Turn, runId: string): TreeState => ({
  runId,
  threadId: record.threadId,
  tenantId: record.tenantId,
  startedVersion: record.configVersion ?? deps.config.version,
});

export const wakeAnsweredOf =
  (parts: Pick<TreeMoveParts, "deps" | "leases" | "trees" | "clock">): WakeAnswered =>
  async (record) => {
    const { runId, tenantId } = record;
    if (runId === null || record.status !== RESTING) return false;
    const { deps, leases } = parts;
    const state = stateOf(deps, record, runId);
    const take = {
      ...rootTakeOf(deps.pause, { runId, tenantId }, LeaseTakeoverReason.Recovered, true),
      isOver: async (): Promise<boolean> =>
        (await deps.turns.byIds([record.id]))[0]?.status !== RESTING,
      isReading: true,
    };
    const lease = await leases.tryHold(treeOf(state), take);
    if (lease === undefined) return false;
    try {
      // frozen from outside (#1341c): an answered pause does not wake it before `app.unpause`
      if (await isExternallyPaused(leases, treeOf(state))) return false;
      if ((await heldUnread(parts, state, lease)) !== undefined) return false;
      if ((await treeResumeNow(deps, state)) === undefined) {
        await closeLeftAnswers(deps, state, parts.clock.now());
        return false;
      }
      // a compare-and-set from `paused`: a record a holder moved meanwhile is not marked
      const outcome = runningOutcome(record.route, record.costUsd);
      return await deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Paused, outcome);
    } finally {
      await lease.release();
    }
  };

/**
 * A tree parked by `app.pause` (#1341c) whose freeze was lifted but whose record is still `paused`: an
 * `app.unpause` died between the two writes (the mark cleared, the record not yet `running`), and no
 * pending pause, no answer and no `running` record say that the tree has work. Under the tree's
 * lease — a holder moves it, never raced — it is a parked orphan when its record is `paused`, its
 * lease row carries no pause and no pause of the tree is pending or resolved (a business rest is the pauses'
 * own, woken by `wakeAnswered` or an expiry): the record is marked `running` from itself (a
 * compare-and-set from `paused`, the history row `Unpause`), the work recovery continues in the same
 * sweep from the tree's checkpoint. `true` when it marked it; `false` when the lease is held, the tree
 * is frozen (it waits for `app.unpause`), rests at a business pause, or the record moved meanwhile.
 */
export type WakeParked = (record: Turn) => Promise<boolean>;

/**
 * Whether a pause of the tree still waits for its decision or for a pass to take it: a business rest,
 * not a parked tree. Read from the tree's pauses, never from its paused-run row: a pass that `app.pause`
 * parked after a resume leaves the row of the earlier rest in place, stale under the same run id.
 */
export async function isAtBusinessPause(deps: AppDeps, tree: TreeRun): Promise<boolean> {
  const records = await deps.pause?.pauses.findAllByTenantIdAndRootExecutionId(
    tree.tenantId,
    tree.runId,
  );
  return (
    records?.some(
      (pause) => pause.status === PauseStatus.Pending || pause.status === PauseStatus.Resolved,
    ) ?? false
  );
}

/** Whether a thread's last status change is an operator's pause or the lift of one (#1341d), or of a hold. */
const isUnpausing = (last: ThreadStatusTransition | undefined): boolean =>
  last?.toStatus === ThreadStatus.ExternallyPaused ||
  last?.toStatus === ThreadStatus.Held ||
  last?.trigger === StatusTrigger.Unpause ||
  last?.trigger === StatusTrigger.LiftHold;

/**
 * Whether the tree was at work beside an open question when a hold met it: a branch of it was cut short, which no answer continues
 * (`app.unpause` looks at the same itself).
 */
const wasLiftedAtWork = async (
  deps: AppDeps,
  tree: Pick<TreeState, "tenantId" | "runId">,
): Promise<boolean> => {
  const isCutShort = await hasTreeCutShort(readingGraphOf(deps), tree);
  treesReadBy(deps).add(tree.runId);
  return isCutShort;
};

/** Whether such a tree may be one, before its lease is taken: its checkpoint is read then only when this process has read it before (`treesReadBy`). */
const mayBeCutShort = async (
  deps: AppDeps,
  tree: Pick<TreeState, "tenantId" | "runId">,
  last: ThreadStatusTransition | undefined,
): Promise<boolean> =>
  last?.trigger === StatusTrigger.LiftHold &&
  (!treesReadBy(deps).has(tree.runId) || (await wasLiftedAtWork(deps, tree)));

/** Whether it still is one under the lease, the one place the mark is written under. One whose readers died one after another is held (#1878). */
const isToWake = async (
  parts: Pick<TreeMoveParts, "deps" | "leases" | "trees">,
  state: TreeState,
  lease: HeldExecutionLease,
  isResting: boolean,
): Promise<boolean> => {
  if (await isFrozenAtRest(parts, treeOf(state))) return false;
  if (!isResting) return true;
  if ((await heldUnread(parts, state, lease)) !== undefined) return false;
  return wasLiftedAtWork(parts.deps, state);
};

export const wakeParkedOf =
  (
    parts: Pick<TreeMoveParts, "deps" | "leases" | "trees">,
    records: Pick<ExecutionRecordRepository, "statusHistory">,
  ): WakeParked =>
  async (record) => {
    const { runId, threadId, tenantId } = record;
    if (runId === null || record.status !== RESTING) return false;
    const { deps, leases } = parts;
    // the tree as the pause rows and the lease row name it: its version is nothing to read here
    const state = { runId, threadId, tenantId };
    const tree = { tenantId, rootExecutionId: runId };
    // read only, before any lease is taken: a frozen tree and a business rest — most of the `paused`
    // roots the look pages through — cost no write
    if (await isFrozenAtRest(parts, tree)) return false;
    const isResting = await isAtBusinessPause(deps, state);
    const last = (await records.statusHistory(tenantId, threadId)).at(-1);
    // only a tree the history says an operator parked and began to unpause: a `paused` record with no
    // pause rows is no proof (a restarted application with in-memory pauses has none of anyone's)
    if (!(isResting ? await mayBeCutShort(deps, state, last) : isUnpausing(last))) return false;
    const take = {
      ...rootTakeOf(deps.pause, { runId, tenantId }, LeaseTakeoverReason.Recovered, true),
      isOver: async (): Promise<boolean> =>
        (await deps.turns.byIds([record.id]))[0]?.status !== RESTING,
      isReading: true,
    };
    const lease = await leases.tryHold(tree, take);
    if (lease === undefined) return false;
    try {
      if (!(await isToWake(parts, stateOf(deps, record, runId), lease, isResting))) return false;
      const outcome = runningOutcome(record.route, record.costUsd);
      return await deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Paused, outcome, {
        toStatus: ThreadStatus.Running,
        trigger: StatusTrigger.Unpause,
      });
    } finally {
      await lease.release();
    }
  };
