import { ExecutionError } from "../../core/error-families/run-errors.js";
import {
  COMPENSATION_TIMEOUT,
  compensationRecordsOf,
  type CompensationEntry,
  type CompensationRecord,
} from "../../flow/compensation.js";
import { finished } from "../../flow/runtime/compensation/begun-undo.js";
import { settledChildrenOf } from "../../flow/runtime/remote/children-settling.js";
import { mergedEntries, unwound } from "../../flow/runtime/compensation/unwind.js";
import { partMarkOf, type PartMark } from "../../flow/runtime/compensation/undo-names.js";
import { markUndone, withUndoneMarks } from "../../flow/runtime/compensation/unwinding-marks.js";
import { systemClock } from "../../infrastructure/clock.js";
import type { TreeMarks } from "../../infrastructure/execution-lease.repository.js";
import { UndoScope, UndoState, type TreeUndoMark } from "../../infrastructure/execution-undo.js";
import type { AppDeps } from "../app-deps.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";
import { canUnwind, marksOf, checkpointOf, treeSitesOf } from "./tree-unwind-state.js";
import { assertNoneLost } from "./root-losses.js";
import { undoSiteOf, type TreeUnwindCall } from "./tree-undo-sites.js";
import type { UndoTakeover } from "../undo-takeover.js";

/**
 * The undos of a tree's parts that its fence row names as begun (a failed join, step or child): whoever holds the tree ends
 * them, a stopped tree too — a refund is never left half done. A stop accepted while the tree was held undoes nothing more
 * (`left-undone.ts`).
 */

const partsOf = (marks: TreeMarks | undefined): readonly TreeUndoMark[] =>
  // Stryker disable next-line ArrayDeclaration: a bare string has no scope, so the filter below drops it
  (marks?.undos ?? []).filter((undo) => undo.scope === UndoScope.Part);

/** Every entry of the tree, its checkpoint's and the instance's, each undone one closed by its mark. */
export async function entriesOfTree(
  deps: AppDeps,
  state: TreeState,
): Promise<Awaited<ReturnType<typeof checkpointOf>>> {
  const stored = await checkpointOf(deps, state);
  const mirrored = deps.compensation?.registry.entriesOf(treeOf(state), () => true) ?? [];
  const merged = mergedEntries(stored.entries, mirrored);
  return { ...stored, entries: await withUndoneMarks(marksOf(deps, state), merged) };
}

/** The result of finishing one begun part. */
interface EndedPartResult {
  readonly closed: readonly CompensationEntry[];
  readonly failures: readonly CompensationRecord[];
  readonly cause: unknown;
  readonly keys: readonly string[];
}

/** Undoes what is left of one begun part; the entries it closed and any failures. */
async function endedPart(
  deps: AppDeps,
  state: TreeState,
  call: TreeUnwindCall<unknown>,
  part: { readonly undo: TreeUndoMark; readonly mark: PartMark },
): Promise<EndedPartResult> {
  const { undo, mark } = part;
  const stored = await entriesOfTree(deps, state);
  const { entries } = stored;
  const keys = new Set(mark.entries);
  const { reason } = mark;
  const { sites, record, tally, prices } = await treeSitesOf(deps, state, {
    ...call,
    reason,
    stored,
  });
  const marks = marksOf(deps, state);
  const beginning = { undo, lease: call.lease, cause: mark.failure, reason };
  const done = await unwound({
    tree: treeOf(state),
    beginning,
    covers: (entry) => keys.has(entry.key),
    runs: () => false,
    known: entries.filter((entry) => keys.has(entry.key)),
    undoSiteOf: (entry) => undoSiteOf(sites, entry),
    parts: deps.compensation,
    stepEntries: deps.stepEntries,
    clock: deps.clock ?? systemClock,
    timeout: deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    isSealing: false,
    record,
    tally,
    prices,
    onUndone: (entry) => markUndone(marks, entry),
  });
  await record(done.usage);
  // also when an earlier holder undid the last of it and died before it said so
  if (done.failures.length === 0) await finished(beginning, treeOf(state));
  return { closed: done.closed, failures: done.failures, cause: mark.failure, keys: mark.entries };
}

/** A begun part whose undo failed during takeover: the tree must end without re-running it. */
export interface BegunPartFailure {
  readonly error: ExecutionError.CompensationFailed;
  readonly keys: ReadonlySet<string>;
  readonly records: readonly CompensationRecord[];
}

/** Ends the begun ones of `undos`, each by its mark; the entries closed and any failures. */
async function endedParts(
  deps: AppDeps,
  state: TreeState,
  call: TreeUnwindCall<unknown> & { readonly takeover?: UndoTakeover },
  parts: readonly { readonly undo: TreeUndoMark; readonly mark: PartMark | undefined }[],
): Promise<{
  readonly closed: readonly CompensationEntry[];
  readonly failure: BegunPartFailure | undefined;
}> {
  // Stryker disable next-line ArrayDeclaration: a bare string has key undefined, which partsOfStopped's keys.has drops
  const closed: CompensationEntry[] = [];
  const failed: EndedPartResult[] = [];
  const begun = parts.flatMap(({ undo, mark }) =>
    undo.state === UndoState.Begun && mark !== undefined ? [{ undo, mark }] : [],
  );
  if (begun.length > 0 && call.takeover !== undefined) {
    const stored = await entriesOfTree(deps, state);
    const keys = new Set(begun.flatMap(({ mark }) => mark.entries));
    await call.takeover.counted(stored.entries.filter((entry) => keys.has(entry.key)));
  }
  for (const { undo, mark } of parts) {
    if (undo.state !== UndoState.Begun) continue;
    if (mark === undefined) {
      const text = `an undo of execution ${state.runId} began and what it covers cannot be read: it is not ended`;
      const subject = { executionId: state.runId, tenantId: state.tenantId };
      deps.log.warn("compensation.part-unreadable", text, subject);
      continue;
    }
    const result = await endedPart(deps, state, call, { undo, mark });
    closed.push(...result.closed);
    if (result.failures.length > 0) failed.push(result);
  }
  const records = failed.flatMap((result) => result.failures);
  const failure =
    records.length === 0
      ? undefined
      : {
          error: new ExecutionError.CompensationFailed({
            failures: records,
            // Stryker disable next-line OptionalChaining: records.length > 0 implies failed.length > 0, so failed[0] is always defined
            cause: failed[0]?.cause,
          }),
          keys: new Set(failed.flatMap((result) => result.keys)),
          records,
        };
  return { closed, failure };
}

/** The undos with what the tree's store says of each; no mark: what it covers cannot be read. */
export const withMarks = (
  deps: AppDeps,
  state: TreeState,
  undos: readonly TreeUndoMark[],
): Promise<readonly { readonly undo: TreeUndoMark; readonly mark: PartMark | undefined }[]> =>
  Promise.all(
    undos.map(async (undo) => ({
      undo,
      mark: await partMarkOf(deps.compensation?.trees, treeOf(state), undo.undoId),
    })),
  );

/**
 * What a stopped tree still has to end: the children settled first, so that no worker undoes beside this holder, then every
 * begun part. The records of what those parts undid; what was finished and in no part stays.
 */
export async function partsOfStopped(
  deps: AppDeps,
  state: TreeState,
  call: TreeUnwindCall<unknown>,
): Promise<readonly CompensationRecord[]> {
  if (!canUnwind(deps)) return [];
  const tree = treeOf(state);
  if ((await call.lease.undoMarksOf?.(tree))?.isHeldStop === true) return [];
  const unknown = await settledChildrenOf(deps.remoteChildren, { ...call, tree });
  await deps.compensation?.registry.undosSettled(tree);
  const marks = await call.lease.undoMarksOf?.(tree);
  // stopped as the way out of a hold meanwhile: nothing more is undone
  if (marks?.isHeldStop === true) return [];
  const parts = await withMarks(deps, state, partsOf(marks));
  const { closed } = await endedParts(deps, state, call, parts);
  await assertNoneLost(deps, { ...call, tree }, unknown);
  if (parts.length === 0) return [];
  // Stryker disable next-line ArrayDeclaration: "Stryker was here" matches no CompensationEntry key
  const keys = new Set(parts.flatMap(({ mark }) => mark?.entries ?? []));
  const { entries } = await entriesOfTree(deps, state);
  return compensationRecordsOf(
    mergedEntries(entries, closed).filter((entry) => keys.has(entry.key)),
  );
}

/** At a take of a tree that goes on: the parts begun under `leaseExecutionId` (default: the root's lease) ended before any step runs. */
export async function partsEndedAtTake(
  deps: AppDeps,
  state: TreeState,
  call: TreeUnwindCall<unknown> & { readonly takeover?: UndoTakeover },
  leaseExecutionId = state.runId,
): Promise<BegunPartFailure | undefined> {
  const undos = partsOf(await call.lease.undoMarksOf?.(treeOf(state)));
  if (undos.length === 0) return undefined;
  // one under another execution's own lease is that execution's to end: its worker may be at it
  const parts = await withMarks(deps, state, undos);
  const own = parts.filter(({ mark }) => mark?.leaseExecutionId === leaseExecutionId);
  return (await endedParts(deps, state, call, own)).failure;
}

/** At a queued child's take: finishes any begun part under the child's own lease before a step runs. */
export async function endBegunChildParts(
  deps: AppDeps,
  row: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
    readonly executionId: string;
  },
  threadId: string,
  lease: TreeUnwindCall<unknown>["lease"],
  signal: AbortSignal,
): Promise<void> {
  const tree = { tenantId: row.tenantId, rootExecutionId: row.rootExecutionId };
  if (((await lease.undoMarksOf?.(tree))?.undos?.length ?? 0) === 0) return;
  const state = {
    tenantId: row.tenantId,
    threadId,
    runId: row.rootExecutionId,
    startedVersion: deps.config.version,
  };
  const failed = await partsEndedAtTake(
    deps,
    state,
    { cause: undefined, signal, lease },
    row.executionId,
  );
  if (failed !== undefined) throw failed.error;
}
