import { isHandedOver } from "../../../app/handed-over-error.js";
import type { BudgetMeter } from "../../../budgets/execution-budgets.js";
import type { SharedCleanupBound } from "../interrupt-wait.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { Clock } from "../../../infrastructure/clock.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { Milliseconds } from "../../../units/index.js";
import {
  CompensationEntryStatus,
  CompensationStatus,
  type CompensationEntry,
  type CompensationRecord,
} from "../../compensation.js";
import { keptUnknownCalls } from "../unknown-calls.js";
import type { StepEntries, StepEntry } from "../step-entries.js";
import type { CompensationParts, UndoEnd } from "./registry.js";
import { keepMixed, keepMixedOnThrow, mixedLeftToPerson, type MixedEntry } from "./mixed-steps.js";
import { bodiesSettled, sealUnwind, undoneOrLeft } from "./unwind-settle.js";
import type { UndoSite } from "./undo.js";

export { bodiesSettled };

/**
 * An automatic unwind (#340): a failed join's (its launch's entries), a child's or a root's that
 * ends without a finish (its execution's, or its whole tree's). It first awaits the running step
 * bodies it covers, up to `compensationTimeout` (S3 Q-A) — one still running then is reported —
 * then undoes the open entries it covers, newest first: the ones it was given (the state's, the
 * checkpoint's) merged with the instance registry's, read again after every undo, so a late body
 * that returns meanwhile is undone too. Each closed entry goes to the registry at once. An entry
 * another unwind undoes right now is not undone a second time (`undoOnce`), and once the whole
 * tree's undo ended, an unwind of a part of it undoes nothing (`isUnwound`). A sealing
 * unwind (a child's, a root's) then seals what it covers: an undoable action that succeeds after it
 * ended is undone at once, in process (Q-B), its spend written by `record`.
 */

/** What one unwind covers and where it undoes. */
export interface UnwindSite {
  readonly tree: ExecutionTree;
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
  /** Where a late undo's spend goes (the ledger, at once). */
  readonly record: (usage: readonly UsageRecord[]) => Promise<void>;
  /**
   * The budgets of the visit the unwind is part of (a failed step's, a join's, a held-back visit's): each undo's
   * spend goes to the ledger as it is made, marked, so the visit's update does not count it again — a cancel may
   * cut the visit off before its update, and nobody else records what its undo cost.
   */
  readonly budgets?: Pick<BudgetMeter, "tally" | "settled"> | undefined;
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
function openNow(site: UnwindSite, done: ReadonlySet<string>): readonly CompensationEntry[] {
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

/** Undoes one entry, mirrored and marked before anyone else of the instance goes on with it. */
function undoneOnce(site: UnwindSite, entry: CompensationEntry): Promise<UndoEnd> {
  const registry = site.parts?.registry;
  const undo = async (): Promise<UndoEnd> => {
    const ran = await undoneOrLeft(site, entry);
    if (!("record" in ran)) return ran;
    const usage = site.budgets?.tally(ran.usage) ?? ran.usage;
    registry?.write(site.tree, [ran.entry]);
    await site.onUndone?.(ran.entry);
    // a write that failed twice stays with the meter, which refuses the next checkpoint; the undo is done all the same
    await site.budgets?.settled().catch((error: unknown) => {
      if (isHandedOver(error)) throw error;
    });
    return { ...ran, usage };
  };
  return registry === undefined ? undo() : registry.undoOnce(site.tree, entry.key, undo);
}

const resultOf = (
  closed: readonly CompensationEntry[],
  usage: readonly UsageRecord[],
  failures: readonly CompensationRecord[],
  skipped: readonly CompensationRecord[],
): Unwound =>
  skipped.length === 0 ? { closed, usage, failures } : { closed, usage, failures, skipped };

const skippedOf = (
  site: UnwindSite,
  rest: readonly CompensationEntry[],
  done: Set<string>,
  reason: string,
): readonly CompensationRecord[] =>
  rest.flatMap((entry) => {
    done.add(entry.key);
    return site.skippedRecordOf === undefined ? [] : [site.skippedRecordOf(entry, reason)];
  });

async function runEntry(
  site: UnwindSite,
  entry: CompensationEntry,
  done: Set<string>,
  acc: {
    closed: CompensationEntry[];
    usage: UsageRecord[];
    failures: CompensationRecord[];
    mixed: MixedEntry[];
  },
): Promise<void> {
  done.add(entry.key);
  const ran = await undoneOnce(site, entry).catch(async (error: unknown) => {
    // an undo's own call of unknown outcome (#1843) holds the tree, named like a step's
    await keptUnknownCalls(site.parts, site.tree, error);
    throw error;
  });
  // its undo would undo another execution's work too (#1621): all others first, then a person looks
  if (!("record" in ran)) {
    acc.mixed.push(ran);
    return;
  }
  acc.closed.push(ran.entry);
  acc.usage.push(...ran.usage);
  if (ran.record.status === CompensationStatus.Failed) acc.failures.push(ran.record);
}

/** Undoes the open entries the unwind covers, newest first (see above). */
export async function unwound(site: UnwindSite): Promise<Unwound> {
  if (site.isStopped === true) return { closed: [], usage: [], failures: [] };
  if (site.skipBodiesWait !== true) await bodiesSettled(site);
  const done = new Set<string>();
  const acc = {
    closed: [] as CompensationEntry[],
    usage: [] as UsageRecord[],
    failures: [] as CompensationRecord[],
    mixed: [] as MixedEntry[],
  };
  const skipped: CompensationRecord[] = [];
  let known = site.known;
  let lookedAfter = false;
  const openWith = (entries: readonly CompensationEntry[]) =>
    openNow({ ...site, known: entries }, done);
  const lookAgain = async (): Promise<void> => {
    if (lookedAfter || site.afterLoop === undefined) return;
    lookedAfter = true;
    known = mergedEntries(known, await site.afterLoop());
  };
  const onThrow = (error: unknown): Promise<never> =>
    keepMixedOnThrow(site, acc.mixed, acc.usage, error);
  for (;;) {
    let open = openWith(known);
    if (open.length === 0) {
      await lookAgain().catch(onThrow);
      open = openWith(known);
      if (open.length === 0) break;
    }
    const [entry] = open;
    if (entry === undefined) break;
    const stopReason = await site.stopReasonBeforeUndo?.().catch(onThrow);
    if (stopReason !== undefined) {
      await lookAgain().catch(onThrow);
      await keepMixed(site, acc.mixed).catch((error: unknown) =>
        keepMixedOnThrow(site, [], acc.usage, error),
      );
      const left = [...acc.mixed, ...openWith(known)].sort(
        (first, second) => second.sequence - first.sequence,
      );
      skipped.push(...skippedOf(site, left, done, stopReason));
      return resultOf(acc.closed, acc.usage, acc.failures, skipped);
    }
    await runEntry(site, entry, done, acc).catch(onThrow);
  }
  await mixedLeftToPerson(site, acc.mixed, acc.usage);
  sealUnwind(site);
  return resultOf(acc.closed, acc.usage, acc.failures, skipped);
}
