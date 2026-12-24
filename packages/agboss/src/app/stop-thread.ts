import type { ThreadAccess } from "../run/thread.js";
import { checkedInterruptMode } from "./interrupt-mode.js";
import { accessOf, operatorCallerOf } from "./operator-caller.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { withinChange } from "../core/made-change.js";
import { ExecutionOperation } from "../core/observability.js";
import { keyTextRuleOf } from "../core/errors.js";
import { namedTenantId } from "../flow/context/tenant-context.js";
import { cancelledPaused, type CancelCommand } from "./cancel-paused.js";
import { InterruptSettlement, remoteInterrupt } from "./cancel-remote.js";
import { requestChecksOf } from "./request-checks.js";
import { writeCancelRequest } from "./cancel-requests.js";
import type { CancelThreadParts } from "./cancel-thread.js";
import type { ThreadKey } from "./live-runs.js";
import type { QueuedSettlement } from "./cancel-queued.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { DEFAULT_EXECUTION_ROLE, runsForeground } from "./execution-role.js";
import { InterruptKind, maskedOperatorReason } from "./interrupt-requests.js";
import {
  InterruptMode,
  StopRequestState,
  type StopOptions,
  type StopOutput,
} from "./interrupt-types.js";

/**
 * `app.stop(threadId, { tenantId, ownerId, reason, mode })` (#1341b): the thread's execution is
 * halted where it stands — what it did is kept, nothing is undone — and its caller's `execute` /
 * `resume` resolves `ExecutionStatus.Stopped`. The twin of `app.cancel`: a run on this instance is
 * marked and told at once (`mode` `Immediate` aborts the step in flight, `AfterStep`, the default,
 * lets it finish and starts none), a paused one is ended here, one on another instance gets the
 * request its holder reads at its next renewal. Idempotent: a stop asked again writes again — the
 * lease store's mark and the tree's key — so one that died half way is completed. `Cancel > Stop`: a
 * thread already cancelled is not stopped.
 */
export async function stopThread(
  parts: CancelThreadParts,
  threadId: string,
  options: StopOptions,
): Promise<StopOutput> {
  const thread = { tenantId: namedTenantId(options.tenantId), threadId };
  const request = { operation: ExecutionOperation.Stop, ...thread };
  const { caller, mode } = await parts.admit(request, async () => {
    const rule = keyTextRuleOf(threadId);
    if (rule !== undefined) throw new ExecutionError.InvalidThreadId({ rule });
    const mode =
      options.mode === undefined
        ? InterruptMode.AfterStep
        : checkedInterruptMode("StopOptions", options.mode);
    const operator = operatorCallerOf("StopOptions", thread.tenantId, options); // #589, #1624
    await parts.known(accessOf(thread, operator));
    return { caller: operator, mode };
  });
  // the reason is kept by the tree (history, mark, key): masked by the workflow's PII policy
  const reason = await maskedOperatorReason(parts.deps, thread.tenantId, options.reason);
  const command: CancelCommand = {
    ownerId: caller.audit,
    reason,
    kind: InterruptKind.Stop,
    mode,
  };
  // what fails from here on may have marked a tree already
  return withinChange(() =>
    stoppedEverywhere(parts, thread, { command, reason, mode, access: accessOf(thread, caller) }),
  );
}

/** A stop as it is written: its command, masked reason and mode. */
interface TreeStop {
  readonly command: CancelCommand;
  readonly reason: string | undefined;
  readonly mode: InterruptMode;
}

/** The thread's trees and its queued roots stopped, as far as this instance's role reaches. */
async function stoppedEverywhere(
  parts: CancelThreadParts,
  thread: ThreadKey,
  call: TreeStop & { readonly access: ThreadAccess },
): Promise<StopOutput> {
  const { access, command } = call;
  // an ingress holds no lease: it settles the queue's roots and writes the request, a worker ends the tree (#1614)
  if (!runsForeground(parts.role ?? DEFAULT_EXECUTION_ROLE)) {
    const { interruptedQueued } = await lazyLoad(import("./cancel-queued.js"));
    const { markedOnly } = await lazyLoad(import("./cancel-marked.js"));
    const queued = await interruptedQueued(parts, access, command);
    const isMarked = await markedOnly(parts, thread, command);
    return { state: stateOfQueued(queued, isMarked) };
  }
  // the trees and the queued roots (#1614) are two stores' business: asked together, so a stop answers when it did before the queue
  const [stopped, queued] = await Promise.all([
    stoppedTrees(parts, thread, call),
    queuedStopped(parts, access, command),
  ]);
  return {
    state: stopped === StopRequestState.NotRunning ? stateOfQueued(queued, false) : stopped,
  };
}

/** The thread's queued roots, stopped: a row nobody claimed is withdrawn and stopped, one a worker claimed is left the request. */
async function queuedStopped(
  parts: CancelThreadParts,
  access: ThreadAccess,
  command: CancelCommand,
): Promise<QueuedSettlement> {
  const { interruptedQueued } = await lazyLoad(import("./cancel-queued.js"));
  return interruptedQueued(parts, access, command);
}

/** The thread's trees this instance moves or can reach, stopped: marked and told, ended when paused, or asked of their holder elsewhere. */
async function stoppedTrees(
  parts: CancelThreadParts,
  thread: ThreadKey,
  call: TreeStop,
): Promise<StopRequestState> {
  const { live } = parts;
  const { command, reason, mode } = call;
  const requestedAt = parts.clock.now().toISOString();
  // a tree moved here: its mark and key first (#909, #1341b), then its holder is told at once
  const trees = live.treesOf(thread);
  for (const tree of trees)
    await writeCancelRequest(parts, tree, {
      ...{ requestedAt, ownerId: command.ownerId ?? null, reason },
      ...{ threadId: thread.threadId, kind: InterruptKind.Stop, mode },
    });
  if (trees.length > 0) {
    await requestChecksOf(live).checked(thread);
    return StopRequestState.Stopping;
  }
  if (await cancelledPaused(parts, thread, undefined, command)) return StopRequestState.Stopped;
  return stateOf(await remoteInterrupt(parts, thread, command));
}

/** A stop's state from what became of the queue's roots: one ended here is stopped, one a worker was asked for is stopping. */
const stateOfQueued = (queued: QueuedSettlement, isMarked: boolean): StopRequestState =>
  queued.withdrawn > 0
    ? StopRequestState.Stopped
    : queued.requested > 0 || isMarked
      ? StopRequestState.Stopping
      : StopRequestState.NotRunning;

const stateOf = (settled: InterruptSettlement): StopRequestState =>
  settled === InterruptSettlement.Ended
    ? StopRequestState.Stopped
    : settled === InterruptSettlement.Requested
      ? StopRequestState.Stopping
      : StopRequestState.NotRunning;
