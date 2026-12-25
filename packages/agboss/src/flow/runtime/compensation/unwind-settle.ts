import { cleanupsRan } from "../interrupt-wait.js";
import { quotedErrorRecordOf } from "../../../pii/known-records.js";
import { timeoutError, timeoutOn } from "../../../infrastructure/clock.js";
import { SILENT_LOG } from "../../../infrastructure/logger.js";
import type { CompensationEntry } from "../../compensation.js";
import { EffectOutcomeUnknownError } from "../hold-errors.js";
import { mixedText } from "./foreign-effects.js";
import { mixedEffectOf, type MixedEntry } from "./mixed-steps.js";
import type { CompensationParts } from "./registry.js";
import { keptAsLeft, leftEntryOf } from "./undo-left.js";
import { undone, type Undone } from "./undo.js";
import type { UnwindSite } from "./unwind.js";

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

/** The entry undone; or left to a person: what its undo would reach is not the step's own, or nobody can say (#1621). */
export async function undoneOrLeft(
  site: UnwindSite,
  entry: CompensationEntry,
): Promise<Undone | MixedEntry> {
  const known = await leftEntryOf(site, entry);
  const ran = await undone(entry, site.undoSiteOf(entry), {
    stores: site.parts?.effects,
    isLeft: known !== undefined,
    isWholeRoot: site.isWholeRoot ?? (() => Promise.resolve(false)),
    isEnding: entry.executionId !== site.goesOn,
    covers: site.covers,
    entries: () => [
      ...site.known,
      ...(site.others ?? []),
      ...(site.parts?.registry.entriesOf(site.tree, () => true) ?? []),
    ],
  });
  if ("record" in ran) {
    toldOfSkip(site, ran);
    return ran;
  }
  return known ?? (await keptAsLeft(site, entry, ran.left ?? { own: [entry.action], others: [] }));
}

/** A line of the log for an undo that was skipped: whose the effects are. */
function toldOfSkip(site: UnwindSite, { entry, record: { skipped } }: Undone): void {
  if (skipped === undefined) return;
  const text = `the undo of ${entry.action} by ${entry.compensator} did not run (${mixedText({ own: [], ...skipped })})`;
  const subject = { executionId: entry.executionId, tenantId: site.tree.tenantId };
  site.parts?.log?.warn("compensation.undo-skipped", text, subject);
}

/** A late undo (Q-B): run at once, its spend recorded; a failure is reported, there is no one to fail. */
async function lateUndo(
  site: UnwindSite,
  parts: CompensationParts,
  entry: CompensationEntry,
): Promise<void> {
  const subject = { executionId: entry.executionId, tenantId: site.tree.tenantId };
  // the report is made outside the try: a report that throws is never taken for the undo's own failure
  let text: string | undefined;
  try {
    const ran = await undoneOrLeft(site, entry);
    if (!("record" in ran)) throw new EffectOutcomeUnknownError([mixedEffectOf(ran)]);
    await site.record(ran.usage);
    const { error } = ran.record;
    if (error !== undefined)
      text = `the late undo of ${entry.action} by ${entry.compensator} failed: ${error.message}`;
  } catch (thrown) {
    text = `the late undo of ${entry.action} did not run: ${quotedErrorRecordOf(thrown).message}`;
  }
  if (text !== undefined)
    (parts.log ?? SILENT_LOG).warn("compensation.late-undo-failed", text, subject);
}

/** Seals what the unwind covers until its executions' last running body returned. */
export function sealUnwind(site: UnwindSite): void {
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
