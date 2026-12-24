import {
  ErasureKind,
  type ErasureJob,
  type ErasureScope,
} from "../infrastructure/execution-erasure.js";
import type { ErasureLook } from "../infrastructure/erasure-look.js";
import { StoreError } from "../core/error-families/store-errors.js";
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

/** How many unfinished jobs one look takes, and how long a job this instance could not finish is left alone at first. */
const SWEEP_PAGE = 20;
const RETRY_FAILED_AFTER: Milliseconds = minutes(5);

/** A job this instance failed on: when it asks for it again, and how long it leaves it alone until then. */
export interface LeftErasure {
  readonly until: number;
  readonly pause: Milliseconds;
}

/** What a sweep remembers between its looks, and where it tells what it could not finish. */
export interface SweepState extends ErasureLook {
  /** The jobs this instance failed on. */
  readonly failed: Map<string, LeftErasure>;
  /** The longest it leaves alone a job that failed on a record nobody can read (`maxErasureRetryPause`). */
  readonly maxRetryPause: Milliseconds;
}

/**
 * How long a job that failed is left alone (#1400). A store that is down comes back by itself, so it is asked again
 * soon; a record that cannot be read waits for an operator, and each look reads the stores in vain: twice as long each
 * time. A request asked again by hand does not wait.
 */
function pauseAfter(error: unknown, before: LeftErasure | undefined, state: SweepState) {
  if (!(error instanceof StoreError.UnreadableRecord)) return RETRY_FAILED_AFTER;
  const grown = before === undefined ? RETRY_FAILED_AFTER : before.pause * 2;
  return Math.min(grown, state.maxRetryPause) as Milliseconds;
}

/** One job taken and finished; `true` when it is no longer running. */
async function resumed(surface: EraseSurface, job: ErasureJob): Promise<boolean> {
  if (job.selector.kind === ErasureKind.Actor)
    return (await actorJobRun(surface, job)).status !== EraseStatus.Running;
  // one look at the undos, never a wait: the sweep goes on, and the next look finds them drained
  const options = { ...optionsOfJob(job.options), undoDrainTimeout: 0 as Milliseconds };
  return (await jobRun(surface, job, job.selector, options)).status !== EraseStatus.Running;
}

/** The jobs that are unfinished no more, by whoever finished them, forgotten: `open` is every one that is. */
function forgetOver(failed: Map<string, LeftErasure>, open: readonly ErasureJob[]): void {
  const jobIds = new Set(open.map(({ jobId }) => jobId));
  for (const jobId of failed.keys()) if (!jobIds.has(jobId)) failed.delete(jobId);
}

/**
 * The recovery sweep's look at the erasures nobody runs (#1471): every unfinished job whose runner's lease is
 * over is taken and finished with the options it was opened with, from the progress it saved — the same report
 * as if the first instance had finished it. One job that fails (its key is not this instance's, a store is down) is
 * told and left for a while, and never stops the others: a look asks for as many jobs as it is to take besides the
 * ones it is leaving. The number of jobs this call took.
 */
export async function resumedErasures(surface: EraseSurface, state: SweepState): Promise<number> {
  const now = () => surface.clock.now().getTime();
  const leave = (jobId: string, pause: Milliseconds): void => {
    state.failed.set(jobId, { until: now() + pause, pause });
  };
  const looked = new Set<string>();
  let taken = 0;
  // a page is the oldest jobs, so one that fails would hold the next ones back: ask again past the failed ones
  for (let more = true; more;) {
    const left = [...state.failed].filter(([, { until }]) => now() < until);
    const skipped = new Set([...looked, ...left.map(([jobId]) => jobId)]);
    const page = await surface.leases.unfinishedErasures(SWEEP_PAGE + skipped.size);
    const fresh = page.filter((job) => !skipped.has(job.jobId));
    more = page.length === SWEEP_PAGE + skipped.size;
    if (!more) forgetOver(state.failed, page);
    for (const job of fresh) {
      if (state.isStopped()) return taken;
      looked.add(job.jobId);
      // an actor request is finished by an instance that holds the key it was sealed under; the others leave it
      if (job.selector.kind === ErasureKind.Actor && surface.keyring === undefined) {
        leave(job.jobId, RETRY_FAILED_AFTER);
        continue;
      }
      try {
        if (await resumed(surface, job)) taken += 1;
      } catch (error) {
        leave(job.jobId, pauseAfter(error, state.failed.get(job.jobId), state));
        state.onFailure(`recovery could not finish erasure ${job.jobId}: ${String(error)}`);
      }
    }
  }
  return taken;
}
