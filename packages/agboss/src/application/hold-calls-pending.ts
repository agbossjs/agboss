import { HELD_STOP_KEY, interruptOfMarks } from "../app/interrupt-requests.js";
import { onLiftOf } from "../app/on-lift.js";
import { readableCallOf } from "../app/held-effects.js";
import { leasingOf } from "../infrastructure/contracts.js";
import { OutboundCallLeaseState } from "../infrastructure/execution-audit-log.repository.js";
import type { HeldTree } from "../infrastructure/execution-hold.js";
import type {
  OutboundCallLease,
  OutboundCallRecord,
} from "../infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../infrastructure/outbound-call-status.js";
import { StatusTrigger } from "../turns/index.js";
import {
  HOLD_POLICY_ACTOR,
  isStillHeld,
  subjectOf,
  type HoldPolicySources,
  type Looked,
} from "./hold-policy-actions.js";

/**
 * Reading and checking the pending outbound call rows a held tree is about to ask again (#1843):
 * every matching row of the tree (including legacy duplicate rows), every attempt (`otherAttempts`),
 * finite timestamps, and live sender lease checks.
 */

/** When the time of the attempt under way is over; none: unreadable, untimed, or ended. */
export function overAt(call: OutboundCallRecord | undefined): number | undefined {
  if (
    call?.status !== OutboundCallStatus.Pending ||
    // Stryker disable next-line ConditionalExpression: Number.isFinite(undefined) is false on the next line
    call.timeout === undefined
  )
    return undefined;
  if (!Number.isFinite(call.timeout) || call.timeout < 0) return undefined;
  const started = Date.parse(call.attemptStartedAt ?? call.recordedAt);
  if (!Number.isFinite(started)) return undefined;
  const end = started + call.timeout;
  return Number.isFinite(end) ? end : undefined;
}

/** Logs a call whose start time or timeout cannot be parsed: ids only, never the raw timestamp. */
function warnUnreadableTime(
  sources: HoldPolicySources,
  tree: HeldTree,
  call: OutboundCallRecord,
): void {
  sources.log.warn(
    "hold.call-time-unreadable",
    `outbound call "${call.name}" (${call.idempotencyKey}) of execution ${tree.rootExecutionId} has an unreadable start time or timeout: it is not asked about by itself and waits for a person`,
    subjectOf(tree),
  );
}

/**
 * Every pending row matching `callIds`: reads all rows of the tree (so legacy duplicate pending rows
 * are all inspected), falling back to `readableCallOf` for a call recorded under another tree.
 * `undefined` when any call lacks a readable, timed pending row.
 */
export async function pendingRowsOf(
  sources: HoldPolicySources,
  tree: HeldTree,
  callIds: readonly string[],
): Promise<readonly OutboundCallRecord[] | undefined> {
  const { outboundCalls } = sources.infrastructure;
  const wanted = new Set(callIds);
  const treeRows = await outboundCalls.findAllByTenantIdAndRootExecutionId(
    tree.tenantId,
    tree.rootExecutionId,
  );
  const matched = treeRows.filter((row) => wanted.has(row.idempotencyKey));
  const seen = new Set(matched.map(({ idempotencyKey }) => idempotencyKey));
  const missing = [...wanted].filter((callId) => !seen.has(callId));
  const extra = await Promise.all(
    missing.map((callId) => readableCallOf(outboundCalls, tree.tenantId, callId)),
  );
  // Stryker disable next-line ArrowFunction: equivalent: line 76 still returns undefined when any missing callId is absent from pendingKeys
  if (extra.some((row) => row === undefined)) return undefined;
  // Stryker disable next-line MethodExpression: equivalent: line 72 already returned undefined if any element of extra was undefined
  const all = [...matched, ...extra.filter((row) => row !== undefined)];
  const pending = all.filter((row) => row.status === OutboundCallStatus.Pending);
  const pendingKeys = new Set(pending.map(({ idempotencyKey }) => idempotencyKey));
  if (callIds.some((callId) => !pendingKeys.has(callId))) return undefined;
  for (const row of pending) {
    if (row.unreadable === true) return undefined;
    if (overAt(row) === undefined) {
      if (row.timeout !== undefined) warnUnreadableTime(sources, tree, row);
      return undefined;
    }
  }
  return pending;
}

/** Every lease that may still hold a pending attempt of `call`: its own and any `otherAttempts`. */
const attemptsOf = (call: OutboundCallRecord): readonly OutboundCallLease[] => [
  { tenantId: call.tenantId, leaseExecutionId: call.leaseExecutionId, token: call.token },
  ...(call.otherAttempts ?? []),
];

/** Whether any pending row or attempt of `calls` may still be under way: its lease is live. */
export async function isHolderAlive(
  { infrastructure }: HoldPolicySources,
  calls: readonly OutboundCallRecord[],
): Promise<boolean> {
  const leases = calls.flatMap(attemptsOf);
  const states = await Promise.all(
    leases.map(({ tenantId, leaseExecutionId, token }) =>
      infrastructure.outboundCalls.leaseStateOf({ tenantId, leaseExecutionId, token }),
    ),
  );
  return states.includes(OutboundCallLeaseState.Live);
}

/** When all pending rows of `calls` are past their timeout and `heldAt + wait`; `undefined` if invalid. */
export function dueAtOf(
  heldAt: number,
  wait: number,
  calls: readonly OutboundCallRecord[],
): number | undefined {
  if (!Number.isFinite(heldAt) || !Number.isFinite(wait)) return undefined;
  let at = heldAt + wait;
  for (const call of calls) {
    const over = overAt(call);
    if (over === undefined) return undefined;
    if (over > at) at = over;
  }
  return Number.isFinite(at) ? at : undefined;
}

/** Whether nobody asked the tree to end or to wait: a cancel, a stop, a pause or an undo under way decides what is next. */
export async function isLeftAlone(
  { infrastructure }: HoldPolicySources,
  tree: HeldTree,
): Promise<boolean> {
  const { executionTrees: trees } = infrastructure;
  const marks = await leasingOf(infrastructure).repository.markedOf(tree);
  if (interruptOfMarks(marks) !== undefined || marks.pause !== undefined) return false;
  if ((await trees.findByIdInTree(tree, HELD_STOP_KEY)) !== undefined) return false;
  return (await onLiftOf({ trees }, tree)) === "continues";
}

/** Whether an ask was already counted for `holdEpoch` (a previous pass crashed mid-lift). */
export const isResumingEpoch = (
  holdEpoch: number,
  asked: readonly { readonly asks: { readonly last?: { readonly liftedEpoch: number } } }[],
): boolean => asked.some(({ asks: { last } }) => last?.liftedEpoch === holdEpoch);

/** Whether the tree is still held at `tree.hold.holdEpoch` for a lift this ask may begin or finish after a crash. */
async function isStillHoldEpoch(
  sources: HoldPolicySources,
  tree: HeldTree,
  asked: readonly { readonly asks: { readonly last?: { readonly liftedEpoch: number } } }[],
): Promise<boolean> {
  if (await isStillHeld(sources, tree)) return true;
  if (!isResumingEpoch(tree.hold.holdEpoch, asked)) return false;
  const { hold } = await leasingOf(sources.infrastructure).repository.pauseOf(tree);
  return hold?.holdEpoch === tree.hold.holdEpoch && hold.reason === tree.hold.reason;
}

/** Re-reads pending rows under the lease and confirms every sender is gone and no mark intervened. */
export async function isReadyUnderLease(
  sources: HoldPolicySources,
  { tree, now }: Looked,
  asked: readonly {
    readonly callId: string;
    readonly asks: { readonly last?: { readonly liftedEpoch: number } };
  }[],
  wait: number,
): Promise<boolean> {
  if (!(await isStillHoldEpoch(sources, tree, asked)) || !(await isLeftAlone(sources, tree)))
    return false;
  const fresh = await pendingRowsOf(
    sources,
    tree,
    asked.map(({ callId }) => callId),
  );
  if (fresh === undefined) return false;
  const dueAt = dueAtOf(tree.hold.heldAt, wait, fresh);
  return dueAt !== undefined && dueAt <= now && !(await isHolderAlive(sources, fresh));
}

/** The latest `LiftHold` sequence and actor in history, when history can be read. */
export interface LiftHistory {
  readonly isKnown: boolean;
  readonly seq?: number | undefined;
  readonly actor?: string | undefined;
}

/** Reads the latest `LiftHold` row in the tree's status history, when history can be read. */
export async function policyLiftSeqOf(
  sources: HoldPolicySources,
  tree: HeldTree,
): Promise<LiftHistory> {
  const { records } = sources.infrastructure;
  if (typeof records.statusHistory !== "function") return { isKnown: false };
  try {
    const found = await records.findByTenantIdAndRunId(tree.tenantId, tree.rootExecutionId);
    if (found === undefined) return { isKnown: false };
    const history = await records.statusHistory(tree.tenantId, found.threadId);
    const last = history.filter((row) => row.trigger === StatusTrigger.LiftHold).at(-1);
    return { isKnown: true, seq: last?.seq, actor: last?.actor };
  } catch {
    return { isKnown: false };
  }
}

/**
 * Classifies who cleared the hold between `before` and `after`:
 * `"policy"` when a new `LiftHold` row names `HOLD_POLICY_ACTOR`, `"operator"` when it names someone else,
 * and `"unknown"` when history could not confirm either (so callers skip `markAskLifted`).
 */
export function liftOutcomeOf(
  before: LiftHistory,
  after: LiftHistory,
): "policy" | "operator" | "unknown" {
  if (!before.isKnown || !after.isKnown) return "unknown";
  if (after.seq === undefined || after.seq === before.seq) return "unknown";
  return after.actor === HOLD_POLICY_ACTOR ? "policy" : "operator";
}
