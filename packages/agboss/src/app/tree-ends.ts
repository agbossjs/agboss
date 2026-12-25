import type { GraphDeps } from "../graph/deps.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../infrastructure/execution-tree.repository.js";
import type { WithdrawalLease } from "../infrastructure/child-queue-results.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import { withoutRecoveryOf } from "./tree-control.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { cleanupsRan, type SharedCleanupBound } from "../flow/runtime/interrupt-wait.js";
import type { AppDeps } from "./app-deps.js";
import type { LiveRuns } from "./live-runs.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { ExecutionLeaseLostError } from "./lease-lost.js";
import { LeasedCheckpointSaver } from "./leased-checkpointer.js";
import { closeTreePauses } from "./tree-end-pauses.js";
import { bookDepsTreePrices } from "./settle-price-booking.js";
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
            confirmHeld: () => confirmedLease(lease),
            stoppedAfterStep: () => lease.stoppedAfterStep,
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

/** The lease and its token, once the store renewed it now; rejects when the holder lost it (#1897). */
async function confirmedLease(lease: HeldExecutionLease): Promise<WithdrawalLease> {
  await lease.renew();
  lease.assertHeld();
  const { leaseExecutionId, storedToken: token } = lease;
  if (token === undefined) throw new ExecutionLeaseLostError({ rootExecutionId: leaseExecutionId });
  return { leaseExecutionId, token };
}

/** The run deps of one pass: its checkpoint writes renew the tree's lease first. */
export const leasedDeps = (deps: AppDeps, lease: HeldExecutionLease): AppDeps =>
  leasedGraphDeps(deps, lease) as AppDeps;

/** Why a tree that finished closes a pause it still had (none in practice, I13). */
const TREE_FINISHED = new Error("the tree finished");

/** What forgetting an ended tree needs from its workflow's app. */
export type TreeEndParts = Pick<TreeMoveParts, "deps" | "trees" | "clock">;

/**
 * The tree ended (finished, failed, cancelled): its checkpoint threads deleted (#1321d), then its keys — a cancel request
 * among them —, and its pauses closed last (#267 AC10, #939): the reason follows `end`. Idempotent, so the orphan
 * look runs it again for a tree whose instance died in the middle. The root's record is terminal
 * before this runs — never earlier: the cancel request goes with the keys, and a recovery of a
 * still `running` root would run a cancelled tree's pass again (#901's class).
 */
export async function forgetTree(
  parts: TreeEndParts,
  state: TreeState,
  cause: unknown = TREE_FINISHED,
): Promise<void> {
  // #1843: book any completed call price (logged on failure so drainTree never overwrites a finished record).
  await bookDepsTreePrices(parts.deps, treeOf(state)).catch(() => undefined);
  // an operator's directive no agent read (#1529): cleared and told missed, never delivered elsewhere
  await (await lazyLoad(import("./steer-end.js"))).missedSteerCleared(parts.deps, state);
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
  if (pause === undefined) {
    await parts.trees.deleteAllInTree(treeOf(state));
    return;
  }
  // its checkpoints, the root's thread and every child's (#1321d): an ended tree is read from its
  // kept record from here on, never from a checkpoint; before the pauses close, so a crash between
  // the two leaves the pause rows for the orphan look, which runs this again
  await pause.checkpointer.deleteThread(state.runId);
  // after the checkpoint, never before (#1152): these keys say which undos ran, and a checkpoint left without them reads as
  // one whose undos are all still open
  await parts.trees.deleteAllInTree(treeOf(state));
  const ends = { stores: pause };
  const site = { ...treeOf(state), threadId: state.threadId };
  const end = { cause: cause instanceof Error ? cause : new Error(String(cause)) };
  await closeTreePauses(ends, site, end, parts.clock.now());
}

/**
 * A pass of the tree ended (#367, #340, #1852): the `onInterrupted` cleanups of its interrupted
 * steps awaited (sharing `cleanupBound` with `PassWait`, up to `shutdownTimeout`, #1341b), its step
 * bodies and visits still running awaited (while the instance stops). If any step is still open
 * when the shutdown deadline fires, the lease is left to expire instead of being released so the
 * next holder raises `HoldReason.EffectOutcomeUnknown` (#1850). Otherwise the undoable actions'
 * in-process mirror is forgotten — they live on in the checkpoint.
 */
export async function passEnded(
  live: Pick<LiveRuns, "stepsClosed" | "stopReason" | "interruption"> & {
    readonly forgetCancelReason?:
      ((thread: { readonly tenantId: string; readonly threadId: string }) => void) | undefined;
  },
  deps: Pick<AppDeps, "stepEntries" | "compensation" | "clock">,
  state: TreeState,
  lease?: Pick<HeldExecutionLease, "leaveToExpire" | "signal">,
  keepEntries = false,
  cleanupBound?: SharedCleanupBound,
): Promise<void> {
  live.forgetCancelReason?.(state);
  const tree = treeOf(state);
  const lost =
    lease === undefined ? live.interruption : AbortSignal.any([lease.signal, live.interruption]);
  await cleanupsRan({
    tree,
    stepEntries: deps.stepEntries,
    timeout: deps.compensation?.interruptTimeout,
    clock: deps.clock,
    bound: cleanupBound,
    // the instance's stop past its timeout ends it too: that stop is bounded already
    lost,
  });
  const open = await live.stepsClosed(tree, deps.stepEntries);
  if (open.length > 0 && lease !== undefined) {
    lease.leaveToExpire(live.stopReason ?? new Error("step still running at shutdown"));
    return;
  }
  // H1 (#1852): never forget entries of a pass whose late write was not stored.
  if (keepEntries) return;
  deps.compensation?.registry.forget(tree);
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
