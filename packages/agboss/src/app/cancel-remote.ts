import { failedUndoThrown } from "./cancel-bound.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { InterruptKind } from "./interrupt-requests.js";
import type { Turn } from "../turns/index.js";
import type { AppDeps } from "./app-deps.js";
import { endHeld, writeCancelRequest, type CancelParts } from "./cancel-requests.js";
import { boundOf, type CancelCommand } from "./cancel-paused.js";
import type { ThreadKey } from "./live-runs.js";
import { treeOf } from "./tree-ends.js";
import type { TreeState } from "./tree-move-types.js";

/** Cancelling a thread whose execution runs on another instance (#360), split from `cancel-requests.ts`. */

/** How many of a thread's last records are looked at for its root's record. */
const RECORDS = 20;

/** A record's tree as its events name it. */
const stateOf = (deps: AppDeps, record: Turn, runId: string): TreeState => ({
  runId,
  threadId: record.threadId,
  tenantId: record.tenantId,
  startedVersion: record.configVersion ?? deps.config.version,
});

/** What became of a requested tree: ended by this call, left to its holder, or nothing to end. */
export enum InterruptSettlement {
  Ended = "ended",
  Requested = "requested",
  None = "none",
}

/** How a tree ends that a request of `kind` ended. */
const endOfKind = (kind: InterruptKind | undefined): string =>
  kind === InterruptKind.Stop ? ExecutionRecordStatus.Stopped : ExecutionRecordStatus.Cancelled;

/** Ends a tree that rests, under its lease. */
async function endedResting(parts: CancelParts, state: TreeState): Promise<InterruptSettlement> {
  const ended = await failedUndoThrown(endHeld(parts, state));
  // an error here is the end of a tree that was over before this call had its lease
  return ended === undefined || ended instanceof Error
    ? InterruptSettlement.None
    : InterruptSettlement.Ended;
}

/**
 * What became of a requested tree after the request: one this call ended (`Ended`) whose undo
 * failed rejects with `ExecutionError.CompensationFailed` (#340 S7 1); a `running` one is its holder's
 * (`Requested`), and so is one whose end takes longer than the cancel's bound (#1850). `Ended` too when a sweep read the request and ended the tree before this call did (#1152).
 */
async function settled(
  parts: CancelParts,
  record: Turn,
  { kind, bound }: CancelCommand,
): Promise<InterruptSettlement> {
  if (record.runId === null) return InterruptSettlement.None;
  const state = stateOf(parts.deps, record, record.runId);
  if (record.status === "running") {
    bound?.leave();
    return InterruptSettlement.Requested;
  }
  if (record.status === "paused") {
    const end = () => endedResting(parts, state);
    return bound === undefined
      ? end()
      : bound.within(treeOf(state), end, InterruptSettlement.Requested);
  }
  // it ended between the request and now: by the request, or the request is withdrawn with the tree's keys
  await parts.trees.deleteAllInTree(treeOf(state));
  return record.status === endOfKind(kind) ? InterruptSettlement.Ended : InterruptSettlement.None;
}

/**
 * A cancel or stop of a thread whose execution runs on another instance (#360, #1341b): every
 * `running` root of the thread gets a request, then is read again — still running: `Requested`
 * (its holder stops within one renewal, or recovery ends it); paused meanwhile: ended here; ended:
 * `None`. A root whose `running` record is not written yet (its budgets, its thread's compaction)
 * is not found: `None` (S1 5). The strongest settlement of the thread's roots.
 */
export async function remoteInterrupt(
  parts: CancelParts,
  thread: ThreadKey,
  command: CancelCommand = {},
): Promise<InterruptSettlement> {
  const { deps, clock } = parts;
  const records = await deps.turns.lastTurns(thread.tenantId, thread.threadId, RECORDS);
  // a root parked by an operator's `app.pause` (#1341c) rests `paused` with no paused run: ended here too
  const running = records.filter(
    (record) =>
      (record.status === "running" || record.status === "paused") &&
      record.workflow === deps.config.name,
  );
  const request = {
    requestedAt: clock.now().toISOString(),
    ownerId: command.ownerId ?? null,
    reason: command.reason,
    threadId: thread.threadId,
    ...(command.kind === undefined ? {} : { kind: command.kind, mode: command.mode }),
  };
  const asked = await askedRoots(parts, thread, running, { request, command });
  const now = asked.length === 0 ? [] : await deps.turns.byIds(asked.map(({ id }) => id));
  const settlements = new Set<InterruptSettlement>();
  for (const record of now) settlements.add(await settled(parts, record, command));
  return (
    [InterruptSettlement.Ended, InterruptSettlement.Requested].find((each) =>
      settlements.has(each),
    ) ?? InterruptSettlement.None
  );
}

/**
 * The roots asked and read again: every running or resting one, each with a run written a request — or, bound to a
 * hold (#1552), the held root only, and only when the lease store took the bound request (the tree still held so).
 */
async function askedRoots(
  parts: CancelParts,
  thread: ThreadKey,
  running: readonly Turn[],
  ask: {
    readonly request: Parameters<typeof writeCancelRequest>[2];
    readonly command: CancelCommand;
  },
): Promise<readonly Turn[]> {
  const { heldBy } = ask.command;
  if (heldBy === undefined) {
    for (const { runId } of running)
      if (runId !== null)
        await writeCancelRequest(
          parts,
          { tenantId: thread.tenantId, rootExecutionId: runId },
          ask.request,
        );
    return running;
  }
  const held = running.filter((record) => record.runId === heldBy.rootExecutionId);
  const tree = { tenantId: thread.tenantId, rootExecutionId: heldBy.rootExecutionId };
  const isAsked =
    held.length > 0 && (await writeCancelRequest(parts, tree, ask.request, boundOf(ask.command)));
  return isAsked ? held : [];
}

/** `remoteInterrupt` of a cancel: `true` when the thread counts as cancelled. */
export async function remoteCancel(
  parts: CancelParts,
  thread: ThreadKey,
  { ownerId, reason, heldBy, bound }: CancelCommand,
): Promise<boolean> {
  const command = { ownerId, reason, heldBy, bound };
  return (await remoteInterrupt(parts, thread, command)) !== InterruptSettlement.None;
}
