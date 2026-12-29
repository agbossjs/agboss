import { cleanupsRan } from "../interrupt-wait.js";
import { timeoutError, timeoutOn } from "../../../infrastructure/clock.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { BudgetMeter } from "../../../budgets/execution-budgets.js";
import type { Clock } from "../../../infrastructure/clock.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { Milliseconds } from "../../../units/index.js";
import {
  CompensationEntryStatus,
  type CompensationEntry,
  type CompensationRecord,
} from "../../compensation.js";
import type { SharedCleanupBound } from "../interrupt-wait.js";
import type { StepEntries, StepEntry } from "../step-entries.js";
import type { UndoBeginning } from "./begun-undo.js";
import { keepMixed, keepMixedOnThrow, type MixedEntry } from "./mixed-steps.js";
import type { CompensationParts } from "./registry.js";
import type { UndoSite } from "./undo.js";
import type { PriceHolds } from "../budget-services.js";

/** What one unwind covers and where it undoes. */
export interface UnwindSite {
  readonly tree: ExecutionTree;
  /** The undo as the tree's fence row records it, and the failure it is for. */
  readonly beginning: UndoBeginning;
  /** Whether an entry is one of the unwind's (its launch's, its execution's, its tree's). */
  readonly covers: (entry: CompensationEntry) => boolean;
  /** Whether a running step body is one it waits for before undoing. */
  readonly runs: (entry: StepEntry) => boolean;
  /** The entries known besides the registry's: the state's or the checkpoint's. */
  readonly known: readonly CompensationEntry[];
  /** Where the undo of an entry runs: its execution's frame and graph. */
  readonly undoSiteOf: (entry: CompensationEntry) => UndoSite;
  readonly parts?: CompensationParts | undefined;
  readonly stepEntries?: StepEntries | undefined;
  readonly clock: Clock;
  readonly timeout: Milliseconds;
  /** Seal what it covers once it ended (a child's or a root's unwind; never a join's). */
  readonly isSealing: boolean;
  /** The unwind is the whole tree's (a root's): every other one of the tree is over once it ended. */
  readonly isWholeTree?: boolean | undefined;
  /** The ledger: resolves once what the undos spent is in it. */
  readonly record: (usage: readonly UsageRecord[]) => Promise<void>;
  /** Counts what an undo spent as it ends (#1872): the records to keep, marked as counted. */
  readonly tally: (usage: readonly UsageRecord[]) => readonly UsageRecord[];
  /**
   * The budgets of the visit the unwind is part of (a failed step's, a join's, a held-back visit's): each undo's
   * spend goes to the ledger as it is made, marked, so the visit's update does not count it again — a cancel may
   * cut the visit off before its update, and nobody else records what its undo cost.
   */
  readonly budgets?: Pick<BudgetMeter, "tally" | "settled"> | undefined;
  /**
   * The budgets the undos' calls reserve their declared prices in (#1609): without them a call of unknown outcome is
   * reserved nowhere, and its price is lost when an operator or the tree's end finds it carried out.
   */
  readonly prices?: PriceHolds | undefined;
  /** Aborted once the lease is lost: the wait for `onInterrupted` cleanups ends at once (#1341b). */
  readonly lost?: AbortSignal | undefined;
  /** Shared start timestamp so `PassWait`, `bodiesSettled` and `passEnded` share one bound. */
  readonly cleanupBound?: SharedCleanupBound | undefined;
  /** Set when the caller already awaited `bodiesSettled(site)` under the shared bound (never a second wait). */
  readonly skipBodiesWait?: boolean | undefined;
  /** The unwind is a stop's (#1341b): nothing is undone and nothing sealed — what was done stays. */
  readonly isStopped?: boolean | undefined;
  /** Whether it is part of the end of the whole tree (#1621): who relies on an effect ends with it; absent: it is not. */
  readonly isWholeRoot?: (() => Promise<boolean>) | undefined;
  /** The execution that goes on after it (#1621): of that one the unwind undoes a part, every other one it covers has ended. */
  readonly goesOn?: string | undefined;
  /** Entries known here that it does not cover (#1621): one of them may be undoing an effect of a covered one. */
  readonly others?: readonly CompensationEntry[] | undefined;
  /** After each undo ended: its durable mark when it succeeded (a child's, a root's, #340 PR 4). */
  readonly onUndone?: ((entry: CompensationEntry) => Promise<void>) | undefined;
  /**
   * H3 / M1 (#1852): asked before EACH entry's undo. Returning a non-undefined reason stops the
   * unwind without undoing that entry or any later entry, and records the rest via `skippedRecordOf`.
   */
  readonly stopReasonBeforeUndo?: (() => Promise<string | undefined>) | undefined;
  /** Formats a record for an entry left undone after `stopReasonBeforeUndo` stopped the unwind. */
  readonly skippedRecordOf?:
    ((entry: CompensationEntry, reason: string) => CompensationRecord) | undefined;
  /**
   * M3 (#1852): durable last look after the main undo loop ends, regardless of outcome (even when
   * an earlier undo failed). Returned entries are checked against `done`; any still-open ones are
   * undone (re-checking `stopReasonBeforeUndo`) or named via `skippedRecordOf`.
   */
  readonly afterLoop?: (() => Promise<readonly CompensationEntry[]>) | undefined;
}

/** What an unwind did: the entries it closed (in the order they ended), their spend, the failures. */
export interface Unwound {
  readonly closed: readonly CompensationEntry[];
  readonly usage: readonly UsageRecord[];
  readonly failures: readonly CompensationRecord[];
  /** Entries left undone and named because `stopReasonBeforeUndo` halted the unwind (H3/M1/M3). */
  readonly skipped?: readonly CompensationRecord[];
  /**
   * Ends the undo on the tree's fence row, once its caller knows that no effect of what it covers is of unknown outcome.
   * Nothing for one that undid nothing, nor after a failed undo: it stays begun and is tried again.
   */
  readonly finish: () => Promise<void>;
}

/** Entries by key, the later one winning — except that an open one never reopens a closed one. */
export function mergedEntries(
  ...lists: readonly (readonly CompensationEntry[])[]
): readonly CompensationEntry[] {
  const merged = new Map<string, CompensationEntry>();
  for (const entry of lists.flat()) {
    const known = merged.get(entry.key);
    const reopens =
      known !== undefined &&
      known.status !== CompensationEntryStatus.Open &&
      entry.status === CompensationEntryStatus.Open;
    if (!reopens) merged.set(entry.key, entry);
  }
  return [...merged.values()];
}

/** The open entries of the unwind not undone yet, newest first. */
export function openNow(site: UnwindSite, done: ReadonlySet<string>): readonly CompensationEntry[] {
  if (site.isWholeTree !== true && site.parts?.registry.isUnwound(site.tree) === true) return [];
  // Stryker disable next-line ArrayDeclaration: a stray string is no open entry, so the filter below drops it
  const mirrored = site.parts?.registry.entriesOf(site.tree, site.covers) ?? [];
  return mergedEntries(site.known, mirrored)
    .filter(
      (entry) =>
        site.covers(entry) && entry.status === CompensationEntryStatus.Open && !done.has(entry.key),
    )
    .sort((first, second) => second.sequence - first.sequence);
}

export const resultOf = (
  closed: readonly CompensationEntry[],
  usage: readonly UsageRecord[],
  failures: readonly CompensationRecord[],
  skipped: readonly CompensationRecord[],
  finish: () => Promise<void>,
): Unwound =>
  skipped.length === 0
    ? { closed, usage, failures, finish }
    : { closed, usage, failures, skipped, finish };

export const skippedOf = (
  site: UnwindSite,
  rest: readonly CompensationEntry[],
  done: Set<string>,
  reason: string,
): readonly CompensationRecord[] =>
  rest.flatMap((entry) => {
    done.add(entry.key);
    return site.skippedRecordOf === undefined ? [] : [site.skippedRecordOf(entry, reason)];
  });

export interface UnwindAcc {
  readonly closed: CompensationEntry[];
  readonly usage: UsageRecord[];
  readonly failures: CompensationRecord[];
  readonly mixed: MixedEntry[];
}

export async function stoppedUnwind(
  site: UnwindSite,
  acc: UnwindAcc,
  known: () => readonly CompensationEntry[],
  lookAgain: () => Promise<void>,
  done: Set<string>,
  stopReason: string,
): Promise<Unwound> {
  await lookAgain().catch((error: unknown) => keepMixedOnThrow(site, acc.mixed, acc.usage, error));
  await keepMixed(site, acc.mixed).catch((error: unknown) =>
    keepMixedOnThrow(site, [], acc.usage, error),
  );
  const left = [...acc.mixed, ...openNow({ ...site, known: known() }, done)].sort(
    (first, second) => second.sequence - first.sequence,
  );
  const skipped = skippedOf(site, left, done, stopReason);
  return resultOf(acc.closed, acc.usage, acc.failures, skipped, () => Promise.resolve());
}

export const unwindFinishOf = (isOver: boolean, end: () => Promise<void>): (() => Promise<void>) =>
  isOver ? end : () => Promise.resolve();

/** Awaits the running bodies the unwind covers, up to its bound; a body still running is reported. */
async function bodiesReturned(site: UnwindSite): Promise<void> {
  if (site.stepEntries === undefined) return;
  const bound = timeoutOn(site.clock, site.timeout, timeoutError);
  try {
    const running = await site.stepEntries.closedWhere(site.tree, site.runs, bound.signal);
    for (const body of running) {
      const text = `the undo of execution ${body.executionId} goes on while ${body.nodeId} still runs; it is undone when it returns`;
      const subject = { executionId: body.executionId, tenantId: site.tree.tenantId };
      site.parts?.log?.warn("compensation.step-still-running", text, subject);
    }
  } finally {
    bound.release();
  }
}

/**
 * Nothing of what the unwind covers runs any more: its `onInterrupted` cleanups ended, up to
 * `shutdownTimeout` (#1341b), and its bodies returned, up to their own bound.
 */
export async function bodiesSettled(site: UnwindSite): Promise<void> {
  const cleanups = cleanupsRan({
    tree: site.tree,
    stepEntries: site.stepEntries,
    timeout: site.parts?.interruptTimeout,
    clock: site.clock,
    bound: site.cleanupBound,
    lost: site.lost,
    matches: site.runs,
  });
  await Promise.all([cleanups, bodiesReturned(site)]);
}
