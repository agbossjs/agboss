import type { GraphDeps } from "../graph/deps.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../infrastructure/execution-tree.repository.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import { withoutRecoveryOf } from "./tree-control.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { AppDeps } from "./app-deps.js";
import type { LiveRuns } from "./live-runs.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { LeasedCheckpointSaver } from "./leased-checkpointer.js";
import { closeTreePauses } from "./tree-end-pauses.js";
import type { TreeMoveParts, TreeState } from "./tree-moves.js";

/** The tree's key in the stores: its tenant and its root execution. */
export const treeOf = (state: TreeState): ExecutionTree => ({
  tenantId: state.tenantId,
  rootExecutionId: state.runId,
});

/**
 * The graph deps of one pass: checkpoint writes renew `lease`, remote child waits yield it (#333 PR
 * 4), its steps fence with it (#471).
 */
export function leasedGraphDeps<TName extends string>(
  deps: GraphDeps<TName>,
  lease: HeldExecutionLease,
): GraphDeps<TName> {
  if (deps.pause === undefined) return { ...deps, lease };
  const { pause, remoteChildren, childDepsOf } = deps;
  return {
    ...deps,
    lease,
    pause: {
      ...pause,
      checkpointer: new LeasedCheckpointSaver(pause.checkpointer, lease),
    },
    ...(remoteChildren === undefined
      ? {}
      : {
          remoteChildren: {
            ...remoteChildren,
            yieldWhile: (wait) => lease.yieldWhile(wait),
          },
        }),
    ...(childDepsOf === undefined
      ? {}
      : {
          childDepsOf: (workflow) => {
            const child = childDepsOf(workflow);
            return child === undefined ? undefined : leasedGraphDeps(child, lease);
          },
        }),
  };
}

/** The run deps of one pass: its checkpoint writes renew the tree's lease first. */
export const leasedDeps = (deps: AppDeps, lease: HeldExecutionLease): AppDeps =>
  leasedGraphDeps(deps, lease) as AppDeps;

/** Why a tree that finished closes a pause it still had (none in practice, I13). */
const TREE_FINISHED = new Error("the tree finished");

/** What forgetting an ended tree needs from its workflow's app. */
export type TreeEndParts = Pick<TreeMoveParts, "deps" | "trees" | "clock">;

/**
 * The tree ended (finished, failed, cancelled): its keys removed — a cancel request among them —
 * its checkpoint threads deleted (#1321d), and its pauses closed last (#267 AC10, #939): the reason follows `end`. Idempotent, so the orphan
 * look runs it again for a tree whose instance died in the middle. The root's record is terminal
 * before this runs — never earlier: the cancel request goes with the keys, and a recovery of a
 * still `running` root would run a cancelled tree's pass again (#901's class).
 */
export async function forgetTree(
  parts: TreeEndParts,
  state: TreeState,
  cause: unknown = TREE_FINISHED,
): Promise<void> {
  // an operator's directive no agent read (#1529): cleared and told missed, never delivered elsewhere
  await (await lazyLoad(import("./steer-end.js"))).missedSteerCleared(parts.deps, state);
  await parts.trees.deleteAllInTree(treeOf(state));
  // its files age from now (#1316): never before, a running or a paused tree keeps them
  await parts.deps.container.get(FileRepository).markOwnerCompleted({
    tenantId: state.tenantId,
    ownerId: state.runId,
    workflow: parts.deps.config.name,
    completedAt: parts.clock.now(),
  });
  // its queued children (#333 PR 2): a worker still running one stops at its next look
  await parts.deps.remoteChildren?.queue.deleteAllByTenantIdAndRootExecutionId(
    state.tenantId,
    state.runId,
  );
  parts.deps.branchErrors?.forgetExecution(state.runId);
  // no history is kept (`historyTtl: Ttl.None`): the thread's status history goes with its tree,
  // so no row outlives the transient ones (#1341d)
  if (parts.deps.executionHistory === undefined)
    await parts.deps.turns.forgetStatusHistory(state.tenantId, state.threadId);
  const { pause } = parts.deps;
  if (pause === undefined) return;
  // its checkpoints, the root's thread and every child's (#1321d): an ended tree is read from its
  // kept record from here on, never from a checkpoint; before the pauses close, so a crash between
  // the two leaves the pause rows for the orphan look, which runs this again
  await pause.checkpointer.deleteThread(state.runId);
  const ends = { stores: pause };
  const site = { ...treeOf(state), threadId: state.threadId };
  const end = { cause: cause instanceof Error ? cause : new Error(String(cause)) };
  await closeTreePauses(ends, site, end, parts.clock.now());
}

/**
 * A pass of the tree ended (#367, #340): its step bodies still running awaited (while the instance
 * stops), and its undoable actions' in-process mirror forgotten — they live on in its checkpoint.
 */
export async function passEnded(
  live: Pick<LiveRuns, "stepsClosed">,
  deps: Pick<AppDeps, "stepEntries" | "compensation">,
  state: TreeState,
): Promise<void> {
  await live.stepsClosed(treeOf(state), deps.stepEntries);
  deps.compensation?.registry.forget(treeOf(state));
}

/**
 * The reserved tree key of a run no recovery continues: written before its first pass, read only by
 * an instance taking its lease over (`cancel-requests.ts`), gone with the tree's keys.
 */
export const WITHOUT_RECOVERY_KEY = "@agboss/without-recovery";

/** Marks a new root's tree as no recovery's to continue when its call asks so, before its first pass. */
export async function markedIfWithoutRecovery(
  call: object,
  trees: Pick<ExecutionTreeRepository, "saveIfAbsentInTree">,
  tree: ExecutionTree,
): Promise<void> {
  const mark = withoutRecoveryOf(call);
  if (mark !== undefined)
    await trees.saveIfAbsentInTree(tree, WITHOUT_RECOVERY_KEY, {
      callsModel: mark.callsModel,
    });
}

/**
 * #1700: the errors a tree was ended with at its rest (`endedDeferredAtRest`, a fenced holder's
 * deferred failure, #1694) — its record kept and its keys forgotten there. The pass that throws one
 * ends nothing again: a second record kept after the keys went would hold no values and overwrite
 * the first.
 */
const endedWith = new WeakSet<Error>();

/** Keeps `error` as one its tree was ended with; `error`. */
export function treeEndedWith(error: Error): Error {
  endedWith.add(error);
  return error;
}

/** Whether `error` is one its tree was already ended with (`treeEndedWith`). */
export const isTreeEndedWith = (error: unknown): boolean =>
  error instanceof Error && endedWith.has(error);
