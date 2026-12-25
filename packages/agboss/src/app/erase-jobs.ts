import {
  ErasureKind,
  ErasureStatus,
  type ErasureJob,
} from "../infrastructure/execution-erasure.js";
import { isRecord, parsedJson } from "./erase-json.js";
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

const statusOfJob = (job: ErasureJob, progress: ReturnType<typeof progressOf>): EraseStatus => {
  if (job.status === ErasureStatus.Cancelled) return EraseStatus.Cancelled;
  if (job.status === ErasureStatus.Completed) return EraseStatus.Completed;
  if (progress.unfinishedUndo.length > 0 && job.status === ErasureStatus.Blocked)
    return EraseStatus.BlockedByUndo;
  if (progress.isOwnErased === true && (progress.forks ?? []).some((fork) => !fork.isErased))
    return EraseStatus.WaitingForForks;
  return EraseStatus.Running;
};

/** The report a job's row gives: the stored final one once completed, else its progress with the status it is in. */
async function reportOfJob(surface: EraseSurface, job: ErasureJob): Promise<EraseReport> {
  // a final report is the only state with a job id: a progress never has one
  const stored = storedReport(job.state);
  if (stored !== undefined) return stored;
  const progress = progressOf(job.state);
  const status = statusOfJob(job, progress);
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
  const parsed = parsedJson(state);
  // a report of a version before the forks were followed names none
  return isStoredReport(parsed) ? { ...parsed, forks: parsed.forks ?? [] } : undefined;
}

/** The fields a final report is read back by: its job, status, selector, trees, stores and the lists. */
function isStoredReport(
  value: unknown,
): value is Omit<EraseReport, "forks"> & Partial<Pick<EraseReport, "forks">> {
  return (
    isRecord(value) &&
    typeof value.jobId === "string" &&
    typeof value.status === "string" &&
    isRecord(value.selector) &&
    isRecord(value.trees) &&
    isRecord(value.stores) &&
    Array.isArray(value.kept) &&
    Array.isArray(value.unfinishedUndo)
  );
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
