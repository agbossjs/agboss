import { checkedInterruptMode } from "./interrupt-mode.js";
import { accessOf, operatorCallerOf } from "./operator-caller.js";
import { withinChange } from "../core/made-change.js";
import { ExecutionOperation } from "../core/observability.js";
import { keyTextRuleOf } from "../core/errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { namedTenantId } from "../flow/context/tenant-context.js";
import { StatusTrigger, ThreadStatus, type NewStatusTransition } from "../turns/index.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { isAtBusinessPause } from "./answered-wake.js";
import type { CancelThreadParts } from "./cancel-thread.js";
import { maskedOperatorReason } from "./interrupt-requests.js";
import { pausedQueued, type QueuedPause } from "./pause-queued.js";
import { requestChecksOf } from "./request-checks.js";
import {
  InterruptMode,
  PauseRequestState,
  type PauseExecutionOptions,
  type PauseOutput,
} from "./interrupt-types.js";

/**
 * `app.pause(threadId, { tenantId, ownerId, reason, mode })` (#1341c): the thread's execution is
 * frozen from outside — nothing is undone, its checkpoint is kept — until `app.unpause`. A run on this
 * instance is marked and told at once (`mode` `Immediate` aborts the step in flight and fences the
 * tree's token, `AfterStep`, the default, lets the step finish and starts none); one on another
 * instance gets the mark its holder reads at its next renewal; one that rests at a business pause
 * (`@ExternalTask`, `@ToolApproval`) is `dual_paused`: no answer, expiry or channel decision moves it
 * before `app.unpause`; a root still in the durable queue is parked, and no worker starts it (#1890). The mark is the lease row's, with its history row in one transaction, and is
 * written again by every call: an operator's retry completes one that died half way. `Cancel > Stop >
 * Pause`: a thread with a cancel or stop request refuses (`ExecutionError.AlreadyTerminal`), one that
 * ended or never ran answers `NotRunning`.
 */
export async function pauseThread(
  parts: CancelThreadParts,
  threadId: string,
  options: PauseExecutionOptions,
): Promise<PauseOutput> {
  const { live, leases } = parts;
  const thread = { tenantId: namedTenantId(options.tenantId), threadId };
  const { caller, mode } = await parts.admit(
    { operation: ExecutionOperation.Pause, ...thread },
    async () => {
      const rule = keyTextRuleOf(threadId);
      if (rule !== undefined) throw new ExecutionError.InvalidThreadId({ rule });
      const mode =
        options.mode === undefined
          ? InterruptMode.AfterStep
          : checkedInterruptMode("PauseExecutionOptions", options.mode);
      const operator = operatorCallerOf("PauseExecutionOptions", thread.tenantId, options); // #589, #1624
      await parts.known(accessOf(thread, operator));
      return { caller: operator, mode };
    },
  );
  // the reason is kept by the tree (history, lease row): masked by the workflow's PII policy
  const reason = await maskedOperatorReason(parts.deps, thread.tenantId, options.reason);
  const request = { mode, ...(reason === undefined ? {} : { reason }) };
  let marked = 0;
  const mark: Mark = async (tree, status) => {
    const markOne = async (): Promise<void> => {
      await assertNotEnding(leases, tree, threadId);
      const transition = pauseTransitionOf(thread, status, { ownerId: caller.audit, reason });
      await leases.requestPause(tree, request, transition);
    };
    // refused by the first tree nothing is written; by a later one the earlier are paused already
    await (marked === 0 ? markOne() : withinChange(markOne));
    // Stryker disable next-line AssignmentOperator: marked is only tested against 0 (orWithinChange), so decrementing yields the same non-zero check
    marked += 1;
  };
  // a tree moved here: marked first, then its holder is told at once
  const trees = live.treesOf(thread);
  for (const tree of trees) await mark(tree, ThreadStatus.Pausing);
  if (trees.length > 0) {
    await requestChecksOf(live).checked(thread);
  }
  // the roots that did not begin (#1890): no worker starts them until the unpause
  const queued = await orWithinChange(marked, () =>
    pausedQueued(parts, accessOf(thread, caller), mark),
  );
  if (trees.length > 0) return { state: PauseRequestState.Pausing };
  return {
    state: await orWithinChange(marked, () => storedRootsMarked(parts, thread, mark, queued)),
  };
}

/** `step`, told as part of a change when a tree is marked already. */
const orWithinChange = <T>(marked: number, step: () => Promise<T>): Promise<T> =>
  marked === 0 ? step() : withinChange(step);

type Mark = (tree: ExecutionTree, status: ThreadStatus) => Promise<void>;

/**
 * The roots of the thread that are not moved on this instance: a running root belongs to a holder
 * elsewhere (marked for its next renewal), a resting one is frozen now. What the thread is, after.
 */
async function storedRootsMarked(
  parts: CancelThreadParts,
  thread: { readonly tenantId: string; readonly threadId: string },
  mark: Mark,
  queued: QueuedPause,
): Promise<PauseRequestState> {
  const records = await parts.deps.turns.lastTurns(thread.tenantId, thread.threadId, 20);
  const own = records.filter((record) => record.workflow === parts.deps.config.name);
  let state = queued.state;
  for (const record of own) {
    if (record.runId === null || queued.executionIds.has(record.runId)) continue;
    const tree = { tenantId: thread.tenantId, rootExecutionId: record.runId };
    if (record.status === "running") {
      await mark(tree, ThreadStatus.Pausing);
      state = PauseRequestState.Pausing;
    } else if (record.status === "paused") {
      // a business pause open (a pause of the tree pending or answered) or a tree parked by an
      // earlier pause — never read from the paused run, which a park after a resume leaves stale
      const isBusiness = await isAtBusinessPause(parts.deps, {
        tenantId: thread.tenantId,
        runId: record.runId,
      });
      await mark(tree, isBusiness ? ThreadStatus.DualPaused : ThreadStatus.ExternallyPaused);
      if (state !== PauseRequestState.Pausing) state = PauseRequestState.Paused;
    }
  }
  return state;
}

/** A tree with a cancel or stop request is ending: `Cancel > Stop > Pause`, a pause is refused. */
async function assertNotEnding(
  leases: CancelThreadParts["leases"],
  tree: ExecutionTree,
  threadId: string,
): Promise<void> {
  const { isCancelRequested, stop } = await leases.markedOf(tree);
  if (!isCancelRequested && stop === undefined) return;
  throw new ExecutionError.AlreadyTerminal({
    message: `thread "${threadId}" is being ${isCancelRequested ? "cancelled" : "stopped"}: it cannot be paused`,
  });
}

/** The history row of a pause request (#1341d): the thread is `Pausing` (a run), `DualPaused` or `ExternallyPaused` (a rest). */
function pauseTransitionOf(
  thread: { readonly tenantId: string; readonly threadId: string },
  toStatus: ThreadStatus,
  request: { readonly ownerId?: string | undefined; readonly reason?: string | undefined },
): NewStatusTransition {
  return {
    tenantId: thread.tenantId,
    threadId: thread.threadId,
    toStatus,
    trigger: StatusTrigger.Pause,
    ...(request.ownerId === undefined ? {} : { actor: request.ownerId }),
    ...(request.reason === undefined ? {} : { reason: request.reason }),
  };
}
