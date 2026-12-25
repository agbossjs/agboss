import { isHandedOver } from "../../../app/handed-over-error.js";
import type { UsageRecord } from "../../../finops/usage.js";
import { SILENT_LOG } from "../../../infrastructure/logger.js";
import { quotedErrorRecordOf } from "../../../pii/known-records.js";
import { CompensationStatus, type CompensationEntry } from "../../compensation.js";
import { EffectOutcomeUnknownError } from "../hold-errors.js";
import { keptUnknownCalls } from "../unknown-calls.js";
import type { CompensationParts, UndoEnd } from "./registry.js";
import { keepMixedOnThrow, mixedEffectOf, mixedLeftToPerson } from "./mixed-steps.js";
import {
  bodiesSettled,
  mergedEntries,
  openNow,
  resultOf,
  stoppedUnwind,
  unwindFinishOf,
  type UnwindAcc,
  type UnwindSite,
  type Unwound,
} from "./unwind-settle.js";
import { begun, finished, type UndoBeginning } from "./begun-undo.js";
import type { CutUndoSpend } from "./undo.js";
import { undoneOrLeft } from "./undone-entry.js";
import { undoOf, UndoKind } from "./undo-names.js";

export { bodiesSettled, mergedEntries, type UnwindSite, type Unwound };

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
 * ended is undone at once, in process (Q-B), its spend written by `record`. No undo starts before it
 * has begun on the tree's fence row (`begun-undo.ts`): a stop accepted first undoes nothing. These two,
 * an unwind and a late undo, are the only places an undo starts from.
 */

/** A late undo of a part has a name of its own; the whole tree's is over with its end and has none. */
const lateBeginningOf = (site: UnwindSite, entry: CompensationEntry): UndoBeginning | undefined =>
  site.isWholeTree === true
    ? undefined
    : { ...site.beginning, undo: undoOf(UndoKind.Late, entry.key) };

/** Finishes a late undo when it succeeded; returns the warning text when it failed. */
async function finishedLate(
  site: UnwindSite,
  entry: CompensationEntry,
  beginning: UndoBeginning | undefined,
  ran: Awaited<ReturnType<typeof undoneOrLeft>>,
): Promise<string | undefined> {
  if (!("record" in ran)) throw new EffectOutcomeUnknownError([mixedEffectOf(ran)]);
  await site.record(ran.usage);
  const { error } = ran.record;
  if (error === undefined && beginning !== undefined) {
    await site.onUndone?.(ran.entry);
    await finished(beginning, site.tree);
  }
  return error === undefined
    ? undefined
    : `the late undo of ${entry.action} by ${entry.compensator} failed: ${error.message}`;
}

/** A late undo (Q-B): run at once, its spend recorded; a failure is reported, there is no one to fail. */
async function lateUndo(
  site: UnwindSite,
  parts: CompensationParts,
  entry: CompensationEntry,
): Promise<void> {
  const subject = { executionId: entry.executionId, tenantId: site.tree.tenantId };
  let text: string | undefined;
  try {
    const beginning = lateBeginningOf(site, entry);
    if (beginning !== undefined) await begun(beginning, site.tree, [entry], parts);
    const ran = await undoneOrLeft(site, entry, beginning ?? site.beginning, site.record);
    text = await finishedLate(site, entry, beginning, ran);
  } catch (thrown) {
    text = `the late undo of ${entry.action} did not run: ${quotedErrorRecordOf(thrown).message}`;
  }
  if (text !== undefined)
    (parts.log ?? SILENT_LOG).warn("compensation.late-undo-failed", text, subject);
}

/** Seals what the unwind covers until its executions' last running body returned. */
function seal(site: UnwindSite): void {
  const { parts, stepEntries } = site;
  if (!site.isSealing || parts === undefined || stepEntries === undefined) return;
  const undo = (entry: CompensationEntry): void => {
    void lateUndo(site, parts, entry);
  };
  const lift = parts.registry.seal(site.tree, site.covers, undo, site.isWholeTree);
  const never = new AbortController().signal;
  // a body's entry closes when it returns, its visit writes its entry a little later, and a failed
  // step's visit may still be about to undo what the tree's undo covered: the visits, and one bound more
  void stepEntries
    .closedWhere(site.tree, site.runs, never)
    .then(() => stepEntries.visits.closedWhere(site.tree, site.runs, never))
    .then(() => site.clock.sleep(site.timeout))
    .then(lift, lift);
}

/** Undoes one entry, mirrored and marked before anyone else of the instance goes on with it. */
function undoneOnce(
  site: UnwindSite,
  entry: CompensationEntry,
  cut: CutUndoSpend,
): Promise<UndoEnd> {
  const registry = site.parts?.registry;
  const undo = async (): Promise<UndoEnd> => {
    const ran = await undoneOrLeft(site, entry, site.beginning, cut);
    if (!("record" in ran)) return ran;
    const usage = site.tally(ran.usage);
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

async function runEntry(
  site: UnwindSite,
  entry: CompensationEntry,
  done: Set<string>,
  acc: UnwindAcc,
  cut: CutUndoSpend,
): Promise<void> {
  done.add(entry.key);
  const ran = await undoneOnce(site, entry, cut).catch(async (error: unknown) => {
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

/**
 * Undoes the open entries the unwind covers, newest first (see above). What an undo spent is counted as it ends (#1872): one
 * after it may meet a hold or a hand-over, and then nothing is returned.
 */
export async function unwound(site: UnwindSite): Promise<Unwound> {
  const finish = (): Promise<void> => Promise.resolve();
  if (site.isStopped === true) return { closed: [], usage: [], failures: [], finish };
  if (site.skipBodiesWait !== true) await bodiesSettled(site);
  const covered = openNow(site, new Set());
  if (covered.length > 0) await begun(site.beginning, site.tree, covered, site.parts);
  const done = new Set<string>();
  const acc: UnwindAcc = { closed: [], usage: [], failures: [], mixed: [] };
  let known = site.known;
  let lookedAfter = false;
  const count = (spent: readonly UsageRecord[]): void => {
    acc.usage.push(...site.tally(spent));
  };
  const lookAgain = async (): Promise<void> => {
    if (lookedAfter || site.afterLoop === undefined) return;
    lookedAfter = true;
    known = mergedEntries(known, await site.afterLoop());
  };
  const onThrow = (error: unknown): Promise<never> =>
    keepMixedOnThrow(site, acc.mixed, acc.usage, error);
  for (;;) {
    let open = openNow({ ...site, known }, done);
    if (open.length === 0) {
      await lookAgain().catch(onThrow);
      open = openNow({ ...site, known }, done);
    }
    const [entry] = open;
    if (entry === undefined) break;
    const stopReason = await site.stopReasonBeforeUndo?.().catch(onThrow);
    if (stopReason !== undefined)
      return stoppedUnwind(site, acc, () => known, lookAgain, done, stopReason);
    await runEntry(site, entry, done, acc, count).catch(onThrow);
  }
  await mixedLeftToPerson(site, acc.mixed, acc.usage);
  seal(site);
  const over = unwindFinishOf(covered.length > 0 && acc.failures.length === 0, () =>
    finished(site.beginning, site.tree),
  );
  return resultOf(acc.closed, acc.usage, acc.failures, [], over);
}
