import { meterOf } from "../../budgets/execution-budgets.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { CompensationEntry, CompensationRecord } from "../../flow/compensation.js";
import type { KeptEffect } from "../../flow/runtime/compensation/unknown-effects.js";
import { mergedEntries, type unwound } from "../../flow/runtime/compensation/unwind.js";
import { executionScopeOf } from "../../flow/runtime/carried-scope.js";
import { carrySpend } from "../../flow/runtime/carried-spend.js";
import {
  assertNoneUnknown,
  settledChildrenOf,
  type ChildrenSettling,
} from "../../flow/runtime/remote/children-settling.js";
import { systemClock } from "../../infrastructure/clock.js";
import type { AppDeps } from "../app-deps.js";
import { isCancelEnd } from "../cancel-cut.js";
import type { TreeState as CheckpointState } from "../pause-frame.js";
import { cancelDeadlineOf } from "../remote/children-spend-wait.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";
import { openedUndos, type OpenedUndos } from "./owed-undos.js";
import { assertNoneLost, assertNoneOwed } from "./root-losses.js";
import type { TreeUndoSites, TreeUnwindCall, TreeUnwound } from "./tree-undo-sites.js";
import { undoLedgerOf } from "./tree-unwind-state.js";

export { undoLedgerOf };

/** A tree undone in full (#1843): what it has open, and what a cancelled one owes for calls carried out after all. */

/** Writes the undo's spend to the execution's budgets' counters at once. */
export async function recordAtOnce(
  deps: AppDeps,
  checkpoint: CheckpointState,
  usage: readonly UsageRecord[],
): Promise<void> {
  if (deps.budgets === undefined) return;
  await meterOf(deps.budgets, checkpoint.budgets ?? [], 0).record(usage);
}

/** One remote-child wait before `canUnwind` (#1850, #1872 Option A); bounded by one lease from the cancel mark. */
export async function settleBeforeUnwind<TCause>(
  deps: AppDeps,
  state: TreeState,
  tree: ReturnType<typeof treeOf>,
  call: TreeUnwindCall<TCause>,
): Promise<{
  readonly unknown: readonly KeptEffect[];
  readonly extra: { readonly unknownSpend?: readonly UsageRecord[] };
}> {
  const unknownSpend: UsageRecord[] = [];
  const onStillRunning = (records: readonly UsageRecord[]): void => {
    unknownSpend.push(...records);
  };
  const spendDeadlineAt =
    call.isLook === true
      ? 0
      : await cancelDeadlineOf(deps.compensation?.trees, tree, deps.clock ?? systemClock);
  const unknown = await settledChildrenOf(deps.remoteChildren, {
    ...call,
    tree,
    isEvery: true,
    isCancelled: isCancelEnd(call.cause),
    spendDeadlineAt,
    onStillRunning,
  });
  if (unknownSpend.length > 0) carrySpend(call.cause, unknownSpend, executionScopeOf(state.runId));
  return { unknown, extra: unknownSpend.length === 0 ? {} : { unknownSpend } };
}

/** What a cancelled tree owes for calls carried out after all (#1843), its spend written at once; nothing for any other end. */
async function owedUndosOf(
  sites: TreeUndoSites,
  cause: unknown,
  known: readonly CompensationEntry[],
  unknown: readonly KeptEffect[],
): Promise<OpenedUndos> {
  if (!isCancelEnd(cause)) return { entries: [], byHand: [], usage: [] };
  const owed = await openedUndos(sites, known, unknown);
  await recordAtOnce(sites.deps, sites.checkpoint, owed.usage);
  return owed;
}

/** Holds the tree while the outcome of an effect of it is not known: for a cancel, of one whose undo would be owed. */
const assertNothingInDoubt = (
  sites: TreeUndoSites,
  call: ChildrenSettling & Pick<TreeUnwindCall<unknown>, "cause">,
  unknown: readonly KeptEffect[],
  { byHand }: OpenedUndos,
): Promise<void> =>
  isCancelEnd(call.cause)
    ? assertNoneOwed(sites, call, byHand)
    : assertNoneLost(sites.deps, call, unknown);

/** What one run over the tree's open entries undid. */
export type TreeUndone = Awaited<ReturnType<typeof unwound>>;

/** Drops entries whose undo already ran and failed during takeover so they are not run again. */
export const withoutAlreadyFailed = (
  entries: readonly CompensationEntry[],
  skip: ReadonlySet<string> | undefined,
): readonly CompensationEntry[] =>
  skip === undefined ? entries : entries.filter((entry) => !skip.has(entry.key));

/** Merges prior failed undo records from takeover without duplicating by idempotency key. */
export function withPriorFailures<TCause>(
  result: TreeUnwound<TCause>,
  prior: readonly CompensationRecord[] | undefined,
): TreeUnwound<TCause> {
  if (prior === undefined || prior.length === 0) return result;
  const seenKeys = new Set(result.compensations.map((c) => c.compensated.idempotencyKey));
  const missing = prior.filter((c) => !seenKeys.has(c.compensated.idempotencyKey));
  return missing.length === 0
    ? result
    : { ...result, compensations: [...missing, ...result.compensations] };
}

/**
 * Undoes what the tree has open and what it owes, and holds it while an outcome is in doubt. A call settled while the undo ran
 * was in doubt when it began and is not at its end: what it owes is asked for once more, when no call can change any more.
 */
export async function undoneInFull(
  sites: TreeUndoSites,
  call: ChildrenSettling & Pick<TreeUnwindCall<unknown>, "cause">,
  left: {
    readonly known: readonly CompensationEntry[];
    readonly mirrored: readonly CompensationEntry[];
    readonly unknown: readonly KeptEffect[];
  },
  undo: (entries: readonly CompensationEntry[]) => Promise<TreeUndone>,
): Promise<TreeUndone> {
  const { known, mirrored, unknown } = left;
  const owed = await owedUndosOf(sites, call.cause, mergedEntries(known, mirrored), unknown);
  const first = await undo([...known, ...owed.entries]);
  if ((first.skipped?.length ?? 0) > 0) return first;
  await assertNothingInDoubt(sites, call, unknown, owed);
  const undone = mergedEntries(known, mirrored, first.closed);
  const late = await owedUndosOf(sites, call.cause, undone, []);
  const second = late.entries.length === 0 ? undefined : await undo([...undone, ...late.entries]);
  assertNoneUnknown(late.byHand);
  if (second === undefined) return first;
  const skipped = [...(first.skipped ?? []), ...(second.skipped ?? [])];
  return {
    ...second,
    closed: [...first.closed, ...second.closed],
    failures: [...first.failures, ...second.failures],
    ...(skipped.length === 0 ? {} : { skipped }),
  };
}
