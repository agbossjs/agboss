import {
  ErasureKind,
  ErasureStatus,
  type ErasureJob,
  type ErasureScope,
} from "../infrastructure/execution-erasure.js";
import { lookedForks, namedForks, openedForks } from "./erase-forks.js";
import { draining } from "./erase-drain.js";
import { calledOptionsOf, keptOptionsOf } from "./erase-options.js";
import { erasing } from "./erase-phases.js";
import { keptOf, progressOf, reported, type Progress } from "./erase-report.js";
import { settled, type HeldJob } from "./erase-run-settle.js";
import { census } from "./erase-scope.js";
import { claimedJob, save, sourcesOf, type EraseSurface } from "./erase-surface.js";
import { EraseStatus, type EraseOptions, type EraseReport } from "./erase-types.js";

/** One run of an erasure job of a scope (#1471, ADR-0037), and of the requests of its forks (#1621). */

/** What a run of a job is asked: whether it takes the forks' requests too, or leaves them to the sweep that found it. */
export interface JobRun {
  readonly scope: ErasureScope;
  /** The call's options; none: a look of the recovery sweep, which goes by the job's and never waits. */
  readonly called?: EraseOptions | undefined;
  readonly runsForks: boolean;
}

/** What the runner of a job goes by: the options that hold for it now, and whether this is one look or a call that waits. */
interface RunnerOptions {
  readonly scope: ErasureScope;
  readonly options: EraseOptions;
  readonly isLook: boolean;
}

/**
 * The selector's own data: its undos drained, a request opened for each fork, then every store — each step skipped when an
 * earlier run did it. `stuck`: an undo has not drained, and nothing of the selector or its forks was erased.
 */
async function ownErased(
  surface: EraseSurface,
  job: ErasureJob,
  { scope, options, isLook }: RunnerOptions,
): Promise<{ readonly progress: Progress; readonly marked: number; readonly stuck: boolean }> {
  const saved = progressOf(job.state);
  const from =
    job.status === ErasureStatus.Blocked
      ? { ...saved, forks: await namedForks(surface, scope) }
      : saved;
  const drained = await draining(surface, job, { scope, options, from, isLook });
  if (drained.stuck) return { ...drained, marked: surface.clock.monotonicNow() };
  const opened = await openedForks(surface, job, { scope, options, progress: drained.progress });
  const { progress: erased, marked } = await erasing(surface, job, scope, opened);
  if (opened.isOwnErased === true) return { progress: erased, marked, stuck: false };
  // read once more: a fork's claim and the mark of its source meet on the source's row, so one committed late is seen now, and
  // has its request before this one says that its own data is gone
  const reread = await openedForks(surface, job, { scope, options, progress: erased });
  const progress = { ...reread, isOwnErased: true };
  await save(surface, job, ErasureStatus.Erasing, progress);
  return { progress, marked, stuck: false };
}

/**
 * One look at each fork's own request this instance can take, with no wait for an undo: the ones whose own data is erased. One
 * that fails stays unfinished and stops no other: the sweep takes it again and says why.
 */
async function takenForks(
  surface: EraseSurface,
  { job, progress }: HeldJob,
): Promise<readonly HeldJob[]> {
  const held: HeldJob[] = [];
  // Stryker disable next-line ArrayDeclaration: equivalent: lookedForks preserves undefined jobId and the loop skips it
  for (const fork of await lookedForks(surface, progress.forks ?? [])) {
    if (fork.isErased || fork.jobId === undefined) continue;
    const taken = await claimedJob(surface, fork.jobId);
    if (taken === undefined || taken.selector.kind === ErasureKind.Actor) continue;
    const { selector: scope } = taken;
    try {
      const own = await ownErased(surface, taken, {
        scope,
        options: keptOptionsOf(taken),
        isLook: true,
      });
      if (!own.stuck) held.push({ job: taken, scope, progress: own.progress, marked: own.marked });
    } catch {
      // left as it is: not erased, so this request waits for it
    }
    // the runner's lease of this request goes on for as long as it moves
    await save(surface, job, ErasureStatus.Erasing, progress);
  }
  return held;
}

/**
 * The forks' requests, until a walk over the forks finds none that is new. A fork is looked at before the walk: once it is erased its
 * mark is set, so no fork of it can be claimed any more, and the walk after it sees every one that was.
 */
async function followed(
  surface: EraseSurface,
  own: HeldJob,
  { runsForks, options }: { readonly runsForks: boolean; readonly options: EraseOptions },
): Promise<{ readonly own: HeldJob; readonly held: readonly HeldJob[] }> {
  const { job, scope, marked } = own;
  const held: HeldJob[] = [];
  let progress = own.progress;
  for (;;) {
    if (runsForks) held.push(...(await takenForks(surface, { job, scope, progress, marked })));
    const looked = await lookedForks(surface, progress.forks ?? []);
    const known = new Set(looked.map((fork) => fork.threadId));
    const next = await openedForks(surface, job, { scope, options, progress });
    if ((next.forks ?? []).every((fork) => known.has(fork.threadId)))
      return { own: { job, scope, progress: { ...progress, forks: looked }, marked }, held };
    progress = next;
  }
}

/** Runs the job if this instance can take it (its runner lease is free), else says another instance runs it. */
export async function jobRun(
  surface: EraseSurface,
  opened: ErasureJob,
  run: JobRun,
): Promise<EraseReport> {
  const { scope, called, runsForks } = run;
  const kept = keptOf(surface);
  const found = await census(sourcesOf(surface), scope);
  const job = await claimedJob(surface, opened.jobId);
  if (job === undefined)
    return reported(
      scope,
      { jobId: opened.jobId, status: EraseStatus.Running },
      { progress: progressOf(opened.state), census: found, kept },
    );
  const isLook = called === undefined;
  const options = isLook ? keptOptionsOf(job) : calledOptionsOf(job, called);
  const { progress, marked, stuck } = await ownErased(surface, job, { scope, options, isLook });
  if (stuck)
    return reported(
      scope,
      { jobId: job.jobId, status: EraseStatus.BlockedByUndo },
      { progress, census: found, kept },
    );
  const { own, held } = await followed(
    surface,
    { job, scope, progress, marked },
    { runsForks, options },
  );
  return settled(surface, own, { found, held, isLook });
}
