import {
  ErasureKind,
  type ErasureJob,
  type ErasureScope,
} from "../infrastructure/execution-erasure.js";
import { WakeRefusalReason } from "../infrastructure/wake-refusals.js";
import { minutes, type Milliseconds } from "../units/index.js";
import { isRecord, parsedJson } from "./erase-json.js";
import { EMPTY, keptOf, progressOf, reported } from "./erase-report.js";
import { reachedRags } from "./erase-rags.js";
import { residueOf, withResidue } from "./erase-scrub.js";
import { census, scopeOf } from "./erase-scope.js";
import {
  EraseStatus,
  type EraseOptions,
  type EraseReport,
  type EraseSelection,
} from "./erase-types.js";
import { claimedJob, erasablesOf, sourcesOf, type EraseSurface } from "./erase-surface.js";
import { draining, erasing } from "./erase-phases.js";
import { ErasureError } from "./erase-scope.js";
import { eraseActorIn } from "./erase-actor.js";
import { actorJobRun } from "./erase-actor-run.js";

/**
 * `app.eraseData` (#1471, ADR-0037), the engine: a durable job on the lease store, then phase 1 — the
 * block (set with the job), the cancel of every live tree and the drain of its undo — and phase 2 —
 * `erased_at` on each tree's fence row, then each store's data map actions. Every step is idempotent and
 * the runner is fenced by its job epoch, so a crash is finished by any instance with the same report.
 */

/** The options a job keeps (JSON, no payload): what a resuming instance runs it with. */
const optionsText = (options: EraseOptions): string =>
  JSON.stringify({
    abandonUndo: options.abandonUndo === true,
    undoDrainTimeout: options.undoDrainTimeout,
  });

/** The options a job's text names; anything unreadable is the default (fail closed: no abandoned undo). */
export function optionsOfJob(text: string): EraseOptions {
  const parsed = parsedJson(text);
  if (!isRecord(parsed)) return {};
  const { abandonUndo, undoDrainTimeout } = parsed;
  return {
    abandonUndo: abandonUndo === true,
    ...(typeof undoDrainTimeout === "number"
      ? { undoDrainTimeout: undoDrainTimeout as Milliseconds }
      : {}),
  };
}

/** The request as a durable job: opened (or found), run by this instance if it can take the job. */
export async function eraseDataIn(
  surface: EraseSurface,
  selection: EraseSelection,
  options: EraseOptions = {},
): Promise<EraseReport> {
  if ("actorId" in selection) return eraseActorIn(surface, selection, options);
  const scope = scopeOf(selection);
  if (options.dryRun === true) {
    const found = await census(sourcesOf(surface), scope, options.provenanceManifest);
    return reported(
      scope,
      { jobId: "", status: EraseStatus.DryRun },
      { progress: EMPTY, census: found, kept: keptOf(surface) },
    );
  }
  erasablesOf(surface);
  reachedRags(surface.rags ?? [], scope);
  // the manifest is streamed before the request is opened: a sink that fails leaves no job and no block behind
  if (options.provenanceManifest !== undefined)
    await census(sourcesOf(surface), scope, options.provenanceManifest);
  const opened = await surface.leases.openErasure({
    jobId: surface.newJobId(),
    selector: scope,
    options: optionsText(options),
  });
  return jobRun(surface, opened, scope, options);
}

/** Runs the job if this instance can take it (its runner lease is free), else says another instance runs it. */
async function jobRun(
  surface: EraseSurface,
  opened: ErasureJob,
  scope: ErasureScope,
  options: EraseOptions,
): Promise<EraseReport> {
  const kept = keptOf(surface);
  const found = await census(sourcesOf(surface), scope);
  const job = await claimedJob(surface, opened.jobId);
  if (job === undefined)
    return reported(
      scope,
      { jobId: opened.jobId, status: EraseStatus.Running },
      { progress: progressOf(opened.state), census: found, kept },
    );
  const blocked = await draining(surface, job, { scope, options, from: progressOf(job.state) });
  if (blocked.stuck)
    return reported(
      scope,
      { jobId: job.jobId, status: EraseStatus.BlockedByUndo },
      { progress: blocked.progress, census: found, kept },
    );
  const progress = await erasing(surface, job, scope, blocked.progress);
  const report = withResidue(
    reported(
      scope,
      { jobId: job.jobId, status: EraseStatus.Completed },
      { progress, census: found, kept },
    ),
    await residueOf(surface),
  );
  if (!(await surface.leases.finishErasure(job, JSON.stringify(report))))
    throw new ErasureError("another instance took this erasure over: call it again for its report");
  return report;
}

/** How many unfinished jobs one look takes, and how long a job this instance could not finish is left alone. */
const SWEEP_PAGE = 20;
const RETRY_FAILED_AFTER: Milliseconds = minutes(5);

/** What a sweep remembers between its looks, and where it tells what it could not finish. */
export interface SweepState {
  /** The jobs this instance failed on, by the time of the failure. */
  readonly failed: Map<string, number>;
  readonly onFailure: (text: string) => void;
  /** Called of a job this look leaves unfinished (#786). */
  readonly onLeft?: ((job: ErasureJob, reason: WakeRefusalReason) => Promise<void>) | undefined;
}

/** One job taken and, when nothing blocks it, finished: how it stands. */
async function resumed(surface: EraseSurface, job: ErasureJob): Promise<EraseStatus> {
  if (job.selector.kind === ErasureKind.Actor) return (await actorJobRun(surface, job)).status;
  // one look at the undos, never a wait: the sweep goes on, and the next look finds them drained
  const options = { ...optionsOfJob(job.options), undoDrainTimeout: 0 as Milliseconds };
  return (await jobRun(surface, job, job.selector, options)).status;
}

/** One look at one job; whether it was taken. A job that fails is told, and left for a while. */
async function lookedAt(
  surface: EraseSurface,
  state: SweepState,
  job: ErasureJob,
  now: number,
): Promise<boolean> {
  // an actor request is finished by an instance that holds the key it was sealed under; the others leave it
  if (job.selector.kind === ErasureKind.Actor && surface.keyring === undefined) {
    state.failed.set(job.jobId, now);
    await state.onLeft?.(job, WakeRefusalReason.Blocked);
    return false;
  }
  let isTaken = false;
  try {
    const status = await resumed(surface, job);
    isTaken = status !== EraseStatus.Running;
    if (status === EraseStatus.BlockedByUndo) await state.onLeft?.(job, WakeRefusalReason.Blocked);
  } catch (error) {
    state.failed.set(job.jobId, now);
    state.onFailure(`recovery could not finish erasure ${job.jobId}: ${String(error)}`);
    await state.onLeft?.(job, WakeRefusalReason.Failed);
  }
  return isTaken;
}

/**
 * The recovery sweep's look at the erasures nobody runs (#1471): every unfinished job whose runner's lease is
 * over is taken and finished with the options it was opened with, from the progress it saved — the same report
 * as if the first instance had finished it. One job that fails (its key is not this instance's, a store is down) is
 * told and left for a while, and never stops the others: a look asks for as many jobs as it is to take besides the
 * ones it is leaving. The number of jobs this call took.
 */
export async function resumedErasures(surface: EraseSurface, state: SweepState): Promise<number> {
  const now = surface.clock.now().getTime();
  for (const [jobId, at] of state.failed)
    if (now - at >= RETRY_FAILED_AFTER) state.failed.delete(jobId);
  const looked = new Set<string>();
  let taken = 0;
  // a page is the oldest jobs, so one that fails would hold the next ones back: ask again past the failed ones
  for (let more = true; more;) {
    const skipped = new Set([...looked, ...state.failed.keys()]);
    const page = await surface.leases.unfinishedErasures(SWEEP_PAGE + skipped.size);
    const fresh = page.filter((job) => !skipped.has(job.jobId));
    more = page.length === SWEEP_PAGE + skipped.size;
    for (const job of fresh) {
      looked.add(job.jobId);
      if (await lookedAt(surface, state, job, now)) taken += 1;
    }
  }
  return taken;
}
