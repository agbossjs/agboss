import { accessOf, operatorCallerOf } from "./operator-caller.js";
import { assertNotOwnThread } from "./own-execution.js";
import { withinChange } from "../core/made-change.js";
import { ExecutionOperation } from "../core/observability.js";
import { keyTextRuleOf } from "../core/errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { namedTenantId } from "../flow/context/tenant-context.js";
import type { CancelThreadParts } from "./cancel-thread.js";
import { maskedOperatorReason } from "./interrupt-requests.js";
import type { UnpauseExecutionOptions, UnpauseOutput } from "./interrupt-types.js";
import { unpausedQueued } from "./pause-queued.js";
import type { TreeMoves } from "./tree-moves.js";
import { reportedResultOf } from "./result.js";
import { isLiveRoot, ownOpenRootsOf } from "./thread-roots.js";
import { requeuedUnbegun } from "./unpause-unbegun.js";

/**
 * `app.unpause(threadId, { tenantId, ownerId, reason, signal, onStream, … })` (#1341c): lifts the
 * freeze of `app.pause` — the tree parked at a step boundary continues from its last checkpoint
 * (`onExecutionResume` with `ResumeReason.Unpaused`), one frozen at a business pause (`dual_paused`)
 * waits for its answer again, taking at once what a channel decided or what expired meanwhile. A
 * pause still parking (`Pausing`) is awaited — the lease is the one place the freeze is lifted — so
 * the call returns once the tree moved or rests. A root paused before it began goes back to the durable queue and the call
 * answers at once (`QueuedUnpauseOutput`, #1890). `PauseError.NotPaused` for a thread not frozen from
 * outside (running, or resting at a business pause only), `ExecutionError.AlreadyTerminal` for one
 * that ended, `PauseError.OwnExecution` for a call from a step of the execution itself (#1857), `ExecutionError.IncompatibleResume` when
 * this build may not continue the tree: it stays frozen (#1614). Another tenant's thread does not exist for the caller (#261).
 */
export async function unpauseThread(
  parts: CancelThreadParts & { readonly moves: TreeMoves },
  threadId: string,
  options: UnpauseExecutionOptions & { readonly tenantId?: string | undefined },
): Promise<UnpauseOutput> {
  const { deps, leases, moves } = parts;
  const thread = { tenantId: namedTenantId(options.tenantId), threadId };
  const caller = await parts.admit(
    { operation: ExecutionOperation.Unpause, ...thread },
    async () => {
      const rule = keyTextRuleOf(threadId);
      if (rule !== undefined) throw new ExecutionError.InvalidThreadId({ rule });
      const operator = operatorCallerOf("UnpauseExecutionOptions", thread.tenantId, options); // #589, #1624
      await parts.known(accessOf(thread, operator));
      return operator;
    },
  );
  await assertNotOwnThread(deps.turns, thread);
  // kept in the status history: masked by the workflow's PII policy
  const reason = await maskedOperatorReason(deps, thread.tenantId, options.reason);
  const command = { ownerId: caller.audit, reason };
  // the roots that did not begin first (#1890): a tree that moves below may take long
  const queued = await unpausedQueued(parts, accessOf(thread, caller), command);
  const open = await ownOpenRootsOf(deps, thread);
  // the newest of a root that began and is not over
  const record = open
    .filter(isLiveRoot)
    .filter(({ runId }) => !queued.executionIds.has(runId))
    .at(-1);
  if (record === undefined) {
    if (queued.output !== undefined) return queued.output;
    // one that waits in the queue has not ended, and is not paused either
    if (open.length === 0 && (await hasRecord(deps, thread)))
      throw new ExecutionError.AlreadyTerminal({
        message: `thread "${threadId}" has ended: it cannot be unpaused`,
      });
    throw notPaused(threadId);
  }
  const tree = { tenantId: thread.tenantId, rootExecutionId: record.runId };
  // the database's mark first: a thread not frozen from outside is refused without waiting for a lease
  if ((await leases.pauseOf(tree)).pause === undefined) {
    if (queued.output !== undefined) return queued.output;
    throw notPaused(threadId);
  }
  const startedVersion = record.configVersion ?? deps.config.version;
  const state = { runId: record.runId, ...thread, startedVersion };
  // no step of it ran (#1890): there is nothing to continue, and it goes back to the queue
  const requeued = await requeuedUnbegun(parts, state, options.signal, command);
  if (requeued !== undefined) return requeued;
  const call = { ...options, ownerId: await movingOwnerOf(deps, thread, caller) };
  return withinChange(async () =>
    reportedResultOf(await moves.unpaused(state, call, command), deps),
  );
}

/** Whether the workflow has a record on the thread, by its newest: a thread is of one workflow. */
async function hasRecord(
  { turns, config }: CancelThreadParts["deps"],
  { tenantId, threadId }: { readonly tenantId: string; readonly threadId: string },
): Promise<boolean> {
  const [newest] = await turns.lastTurns(tenantId, threadId, 1);
  return newest?.workflow === config.name;
}

/**
 * Whom the tree moves as: the caller's owner — or, for an operator's `anyOwner` call, the thread's
 * owner, as resume, recovery and expiry do; the operator stays the status history's actor.
 */
async function movingOwnerOf(
  deps: CancelThreadParts["deps"],
  thread: { readonly tenantId: string; readonly threadId: string },
  caller: { readonly ownerId?: string | undefined; readonly anyOwner: boolean },
): Promise<string | undefined> {
  if (!caller.anyOwner) return caller.ownerId;
  return (await deps.turns.threadOwner(deps.config.name, thread.tenantId, thread.threadId))?.owner;
}

const notPaused = (threadId: string): PauseError.NotPaused =>
  new PauseError.NotPaused({ message: `thread "${threadId}" is not paused from outside` });
