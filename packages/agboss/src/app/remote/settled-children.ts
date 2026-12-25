import { OutboundCallStatus } from "../../infrastructure/outbound-call-status.js";
import { isCallOf } from "../compensation/calls-told.js";
import { stillUnknown } from "../held-effects.js";
import { givenUpEnd } from "../../flow/runtime/given-up.js";
import {
  keepUnknownEffects,
  namedEffects,
  unacknowledgedEffects,
  type KeptEffect,
} from "../../flow/runtime/compensation/unknown-effects.js";
import {
  childUnwindingKeyOf,
  markUnwinding,
  unwindingMarkOf,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import type { ChildrenSettling } from "../../flow/runtime/remote/children-settling.js";
import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import { ExecutionLeaseLostError } from "../lease-lost.js";
import { aheadOf, closedKeyOf, overOf, type SettlingParts } from "./children-ahead.js";
import { isUndoableRow, spendOnlyWaitOf } from "./children-spend-wait.js";
import { effectsNowOf, lostEffectsOf } from "./child-losses.js";
import { takeChildLease } from "./child-take.js";
import { OwedReport } from "./owed-report.js";
import { requeuedClaim } from "./look-pacing.js";

/**
 * A tree that ends, or a launch that gives up a child, waits for the children other instances run (#1850) before anything is
 * undone. The instance that ends the tree is the only one that undoes a child's steps, from its checkpoint, so it may read
 * that checkpoint only once nobody can add to it:
 *
 * - a child still queued is withdrawn under its lease, so that no worker starts it. One that waits for a worker again after
 *   it lost one is closed like the last of these;
 * - one its worker still holds the lease of is waited for, however long it takes: this instance cannot undo later what the
 *   other one is still doing. The worker was told to stop, and keeps what its steps did before it completes the row;
 * - one whose worker lost its lease is closed by taking that lease for good. What the worker had under way is named under the
 *   tree's keys as unknown first, and the caller holds the tree for it once everything known is undone.
 *
 * Durable at every step: an instance lost while it waits leaves the tree unwinding, and the next one waits on.
 */

/** How often the rows are read again (another process gives no hint). */
const RECHECK_EVERY: Milliseconds = seconds(1);

/** Whether `effect` has a pending or completed call that `recordedCallsListed` will handle on a cancelled tree. */
async function isHandledByCalls(
  parts: SettlingParts,
  call: ChildrenSettling,
  row: QueuedChildExecution,
  effect: KeptEffect,
): Promise<boolean> {
  if (call.isCancelled !== true || effect.step === undefined) return false;
  const outboundCalls = parts.registry.depsOf(row.workflow)?.compensation?.outboundCalls;
  if (outboundCalls === undefined) return false;
  const calls = await outboundCalls.findAllByTenantIdAndRootExecutionId(
    call.tree.tenantId,
    call.tree.rootExecutionId,
  );
  return calls.some(
    (one) =>
      isCallOf(one, effect.executionId, effect.step) &&
      (one.status === OutboundCallStatus.Pending || one.status === OutboundCallStatus.Completed),
  );
}

/** Names what a lost worker of the child had under way and nobody brought to an end since. */
async function namedLosses(
  parts: SettlingParts,
  call: ChildrenSettling,
  row: QueuedChildExecution,
): Promise<void> {
  const effects = await lostEffectsOf(parts, row);
  const kept: KeptEffect[] = [];
  for (const effect of effects)
    if (!(await isHandledByCalls(parts, call, row, effect))) kept.push(effect);
  const at = { trees: parts.trees, tree: call.tree };
  if (kept.length > 0) await keepUnknownEffects(at, row.executionId, kept);
}

/** Closes a child under its own lease, just taken: nobody runs it again. */
async function closed(
  parts: SettlingParts,
  call: ChildrenSettling,
  row: QueuedChildExecution,
): Promise<void> {
  const { queue, trees } = parts;
  const { tenantId, executionId } = row;
  if (isUndoableRow(parts, row)) await namedLosses(parts, call, row);
  await trees.saveIfAbsentInTree(call.tree, closedKeyOf(executionId), true);
  // the row goes too, so that nobody counts it as running; one another worker claimed meanwhile stays, closed by its key
  if (row.status === ExecutionRecordStatus.Running) await requeuedClaim(parts, row);
  await queue.withdrawByTenantIdAndExecutionIdIfQueued(tenantId, executionId);
}

/** Settles one child now when that is possible; `false` when its worker still holds it. */
async function settledNow(
  parts: SettlingParts,
  call: ChildrenSettling,
  row: QueuedChildExecution,
): Promise<boolean> {
  const { queue } = parts;
  const { tenantId, executionId } = row;
  const isQueued = row.status === ExecutionRecordStatus.Queued;
  // closed before: a worker that could not take it put it back
  if (
    isQueued &&
    (await parts.trees.findByIdInTree(call.tree, closedKeyOf(executionId))) !== undefined
  ) {
    await queue.withdrawByTenantIdAndExecutionIdIfQueued(tenantId, executionId);
    return true;
  }
  const lease = await takeChildLease(parts, row, false);
  if (lease === undefined) return false;
  let isRetired = false;
  try {
    await closed(parts, call, row);
    isRetired = true;
  } finally {
    await lease.release({ isRetired });
  }
  return true;
}

/** Until one of the children ends in this process, or the next look is due. */
async function nextLook(
  parts: SettlingParts,
  rows: readonly QueuedChildExecution[],
  signal: AbortSignal,
  waitMs: Milliseconds = RECHECK_EVERY,
): Promise<void> {
  const watches = rows.map((row) =>
    remoteChildSignals.watchEnd(treeKeyOf(row.tenantId, row.executionId)),
  );
  try {
    const until = AbortSignal.any([signal, ...watches.map((watch) => watch.signal)]);
    await parts.clock.sleep(waitMs, until);
  } finally {
    for (const watch of watches) watch.close();
  }
}

/** A child the end waits for, with the undoable actions it still runs. */
async function namedWait(parts: SettlingParts, row: QueuedChildExecution): Promise<string> {
  const effects = await effectsNowOf(parts, row);
  const running = effects.length === 0 ? "" : ` that runs ${namedEffects(effects)}`;
  return `${row.workflow} (${row.executionId})${running}`;
}

/** Says once, after `compensationTimeout`, which children the end still waits for. */
function waitTold(parts: SettlingParts, call: ChildrenSettling) {
  const since = parts.clock.now().getTime();
  let isTold = false;
  return async (rows: readonly QueuedChildExecution[]): Promise<void> => {
    if (isTold || parts.clock.now().getTime() - since < parts.timeout) return;
    isTold = true;
    const { tenantId, rootExecutionId } = call.tree;
    const names = (await Promise.all(rows.map((row) => namedWait(parts, row)))).join(", ");
    parts.log.warn(
      "compensation.child-still-running",
      `the undo of execution ${rootExecutionId} waits for ${names}, told to stop and still running on another instance: it goes on once they end or their instance is lost`,
      { executionId: rootExecutionId, tenantId },
    );
  };
}

/** The children below a child that was given up are told to stop too: only its own worker would tell them. */
async function toldToStop(
  parts: SettlingParts,
  call: ChildrenSettling,
  rows: readonly QueuedChildExecution[],
): Promise<void> {
  if (call.childExecutionId === undefined) return;
  const mark = unwindingMarkOf(givenUpEnd(call.childExecutionId));
  for (const { executionId } of rows)
    if (executionId !== call.childExecutionId)
      await markUnwinding(
        { trees: parts.trees, tree: call.tree, key: childUnwindingKeyOf(executionId) },
        mark,
      );
}

async function finishOver(
  parts: SettlingParts,
  call: ChildrenSettling,
  rows: readonly QueuedChildExecution[],
  owed: OwedReport,
): Promise<void> {
  for (const row of await overOf(parts, call, rows))
    if (isUndoableRow(parts, row)) await namedLosses(parts, call, row);
  if (rows.length > 0) owed.settled();
}

async function untilSettled(parts: SettlingParts, call: ChildrenSettling): Promise<void> {
  const { tenantId, rootExecutionId } = call.tree;
  const tell = waitTold(parts, call);
  const owed = new OwedReport(parts, call);
  for (;;) {
    call.signal.throwIfAborted();
    const rows = await parts.queue.findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId);
    const ahead = await aheadOf(parts, call, rows);
    // read again after the last one settled: it may have queued a child of its own
    if (ahead.length === 0) return finishOver(parts, call, rows, owed);
    await toldToStop(parts, call, ahead);
    const running: QueuedChildExecution[] = [];
    for (const row of ahead) if (!(await settledNow(parts, call, row))) running.push(row);
    if (running.length === 0) continue;
    const spendWait = spendOnlyWaitOf(parts, call, running, RECHECK_EVERY);
    if (spendWait === "done") return finishOver(parts, call, rows, owed);
    if (spendWait !== "not-spend-only") {
      await nextLook(parts, running, call.signal, spendWait);
      continue;
    }
    // the tree is marked unwinding and its record runs: the recovery sweep waits on, beside the other trees
    if (call.isLook === true) throw new ExecutionLeaseLostError({ rootExecutionId });
    owed.running(running);
    await tell(running);
    await nextLook(parts, running, call.signal);
  }
}

/** Waits for the children, then gives the tree's unknown effects no operator has acknowledged yet. */
export async function settledChildren(
  parts: SettlingParts,
  call: ChildrenSettling,
): Promise<readonly KeptEffect[]> {
  await untilSettled(parts, call);
  const at = { trees: parts.trees, tree: call.tree };
  const effects = await unacknowledgedEffects(
    at,
    async () => (await parts.leases.pauseOf(call.tree)).hold !== undefined,
  );
  // a call listed before a crash may have been settled since (#1843)
  return stillUnknown(parts, call.tree.tenantId, effects);
}
