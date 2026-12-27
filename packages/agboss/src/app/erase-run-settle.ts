import {
  ErasureStatus,
  type ErasureJob,
  type ErasureScope,
} from "../infrastructure/execution-erasure.js";
import { duringChange } from "../core/made-change.js";
import { latestForkMarkedAt, lookedForks } from "./erase-forks.js";
import { holdersStopped } from "./erase-holders.js";
import { keptOf, reported, type Progress } from "./erase-report.js";
import { ErasureError, census, type Census } from "./erase-scope.js";
import { residueOf, withResidue } from "./erase-scrub.js";
import { RELEASED, givenBack, save, sourcesOf, type EraseSurface } from "./erase-surface.js";
import { EraseStatus, type EraseReport } from "./erase-types.js";

/** A request this instance holds, its own data erased. */
export interface HeldJob {
  readonly job: ErasureJob;
  readonly scope: ErasureScope;
  readonly progress: Progress;
  readonly marked: number;
}

/** The job's final report, kept with it; `undefined` when another instance took it over. */
async function finished(
  surface: EraseSurface,
  { job, scope, progress }: HeldJob,
  found?: Census,
): Promise<EraseReport | undefined> {
  const report = withResidue(
    reported(
      scope,
      { jobId: job.jobId, status: EraseStatus.Completed },
      {
        progress,
        census: found ?? (await census(sourcesOf(surface), scope)),
        kept: keptOf(surface),
      },
    ),
    await residueOf(surface),
  );
  return (await surface.leases.finishErasure(job, JSON.stringify(report))) ? report : undefined;
}

/** A request with nothing left to do but to wait for its forks, given back: anybody may ask for it again at once. */
const waits = (surface: EraseSurface, { job, progress }: HeldJob): Promise<void> =>
  save(surface, job, ErasureStatus.Erasing, progress, RELEASED);

const maxAt = (left: number | undefined, right: number | undefined): number | undefined =>
  left === undefined ? right : right === undefined ? left : Math.max(left, right);

/**
 * The latest wall-clock mark across `progress` and its still-erasing forks (#1621), and the monotonic time to wait from: if a
 * fork was marked more recently than `progress.markedAt` (e.g. by another instance), the wait runs from now.
 */
async function waitAtOf(
  surface: EraseSurface,
  progress: Progress,
  forks: readonly NonNullable<Progress["forks"]>[number][],
  marked: number,
): Promise<{ readonly marked: number; readonly waitMarkedAt: number | undefined }> {
  const forkMarkedAt = await latestForkMarkedAt(surface, forks);
  const isForkNewer =
    forkMarkedAt !== undefined &&
    (progress.markedAt === undefined || forkMarkedAt > progress.markedAt);
  return {
    marked: isForkNewer ? Math.max(marked, surface.clock.monotonicNow()) : marked,
    waitMarkedAt: maxAt(progress.markedAt, forkMarkedAt),
  };
}

/**
 * A fork's request this instance holds, ended if the data of its own forks is gone too and no lease can remain; else given back,
 * and the sweep ends it. Its lease may be over by now, for the other forks were looked at since: whoever has it goes on, and
 * the source's request too.
 */
async function settledFork(surface: EraseSurface, fork: HeldJob, isLook: boolean): Promise<void> {
  const forks = await lookedForks(surface, fork.progress.forks ?? []);
  const looked = { ...fork, progress: { ...fork.progress, forks } };
  const allForksErased = forks.every((one) => one.isErased);
  const wait = allForksErased
    ? await waitAtOf(surface, looked.progress, forks, looked.marked)
    : undefined;
  const isWaitOver =
    wait !== undefined &&
    (await holdersStopped(surface, looked.job, {
      progress: looked.progress,
      marked: wait.marked,
      isLook,
      waitMarkedAt: wait.waitMarkedAt,
    }));
  if (isWaitOver) await finished(surface, looked);
  else if (!allForksErased)
    await givenBack(surface, looked.job, {
      status: ErasureStatus.Erasing,
      progress: looked.progress,
    });
}

/** The request ended once every fork's data is gone and no lease can remain, and the forks' requests this instance holds with it; else left waiting for them. */
export async function settled(
  surface: EraseSurface,
  own: HeldJob,
  run: { readonly found: Census; readonly held: readonly HeldJob[]; readonly isLook: boolean },
): Promise<EraseReport> {
  const { job, scope, progress } = own;
  const allErased = (progress.forks ?? []).every((fork) => fork.isErased);
  if (!allErased) {
    for (const fork of run.held) await settledFork(surface, fork, true);
    await waits(surface, own);
    return reported(
      scope,
      { jobId: job.jobId, status: EraseStatus.WaitingForForks },
      { progress, census: run.found, kept: keptOf(surface) },
    );
  }
  const lastMarked = Math.max(own.marked, ...run.held.map((fork) => fork.marked));
  // Stryker disable next-line ArrayDeclaration: equivalent: latestForkMarkedAt skips entries without jobId
  const wait = await waitAtOf(surface, progress, progress.forks ?? [], lastMarked);
  const isStopped = await holdersStopped(surface, job, {
    progress,
    marked: wait.marked,
    isLook: run.isLook,
    waitMarkedAt: wait.waitMarkedAt,
  });
  if (!isStopped) {
    // Stryker disable next-line BooleanLiteral: equivalent: holdersStopped returns false only when isLook is true, whose sole caller passes runsForks: false so run.held is always empty
    for (const fork of run.held) await settledFork(surface, fork, true);
    return reported(
      scope,
      { jobId: job.jobId, status: EraseStatus.Running },
      { progress, census: run.found, kept: keptOf(surface) },
    );
  }
  for (const fork of run.held) await settledFork(surface, fork, run.isLook);
  const report = await finished(surface, own, run.found);
  if (report === undefined)
    throw duringChange(
      new ErasureError("another instance took this erasure over: call it again for its report"),
    );
  return report;
}
