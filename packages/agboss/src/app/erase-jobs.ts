import {
  ErasureKind,
  ErasureStatus,
  type ErasureJob,
} from "../infrastructure/execution-erasure.js";
import { keptOf, progressOf, reported } from "./erase-report.js";
import { ErasureCannotCancelError, ErasureUnknownJobError, census } from "./erase-scope.js";
import { EraseStatus, type EraseReport } from "./erase-types.js";
import { sourcesOf, type EraseSurface } from "./erase-surface.js";
import { actorJobReport } from "./erase-actor-run.js";

/**
 * What an operator asks of a request after it was made (#1471, #1453 decision 116): where it is (`agboss erase
 * status <jobId>`) and calling it off while it is still in phase 1 (`agboss erase cancel <jobId>`). Counts and
 * opaque ids only: a report never holds a payload.
 */

/** The report a job's row gives: the stored final one once completed, else its progress with the status it is in. */
async function reportOfJob(surface: EraseSurface, job: ErasureJob): Promise<EraseReport> {
  if (job.selector.kind === ErasureKind.Actor && job.status !== ErasureStatus.Completed)
    return actorJobReport(surface, job);
  if (job.status === ErasureStatus.Completed) {
    const stored = storedReport(job.state);
    if (stored !== undefined) return stored;
  }
  const progress = progressOf(job.state);
  const status =
    job.status === ErasureStatus.Cancelled
      ? EraseStatus.Cancelled
      : job.status === ErasureStatus.Completed
        ? EraseStatus.Completed
        : progress.unfinishedUndo.length > 0 && job.status === ErasureStatus.Blocked
          ? EraseStatus.BlockedByUndo
          : EraseStatus.Running;
  const { selector } = job;
  if (selector.kind === ErasureKind.Actor) return actorJobReport(surface, job);
  const found = await census(sourcesOf(surface), selector);
  return reported(
    selector,
    { jobId: job.jobId, status },
    { progress, census: found, kept: keptOf(surface) },
  );
}

/** The final report a completed job kept (its `state`); `undefined` when the text is not one. */
function storedReport(state: string): EraseReport | undefined {
  try {
    const parsed: unknown = JSON.parse(state);
    return typeof parsed === "object" && parsed !== null && "jobId" in parsed
      ? (parsed as EraseReport)
      : undefined;
  } catch {
    return undefined;
  }
}

/** `app.erasureStatus`. */
export async function erasureStatusIn(
  surface: EraseSurface,
  jobId: string,
): Promise<EraseReport | undefined> {
  const job = await surface.leases.erasureJobOf(jobId);
  return job === undefined ? undefined : reportOfJob(surface, job);
}

/** `app.cancelErasure`: phase 1 only; the lease store decides atomically. */
export async function cancelErasureIn(surface: EraseSurface, jobId: string): Promise<EraseReport> {
  const outcome = await surface.leases.cancelErasure(jobId);
  if (outcome.kind === "unknown")
    throw new ErasureUnknownJobError("no erasure request has this id");
  if (outcome.kind === "refused")
    throw new ErasureCannotCancelError(
      `this request is ${outcome.status}: only a request still in phase 1 (blocked) is called off — erased_at is irreversible`,
    );
  return reportOfJob(surface, outcome.job);
}
