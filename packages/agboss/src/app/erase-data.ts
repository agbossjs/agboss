import {
  ErasureKind,
  type ErasureJob,
  type ErasureScope,
} from "../infrastructure/execution-erasure.js";
import type { Milliseconds } from "../units/index.js";
import { EMPTY, keptOf, progressOf, reported } from "./erase-report.js";
import { reachedRags } from "./erase-rags.js";
import { census, scopeOf } from "./erase-scope.js";
import {
  EraseStatus,
  type EraseOptions,
  type EraseReport,
  type EraseSelection,
} from "./erase-types.js";
import { RUNNER_LEASE, erasablesOf, sourcesOf, type EraseSurface } from "./erase-surface.js";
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
    ...(options.undoDrainTimeout === undefined
      ? {}
      : { undoDrainTimeout: options.undoDrainTimeout }),
  });

/** The options a job's text names; anything unreadable is the default (fail closed: no abandoned undo). */
export function optionsOfJob(text: string): EraseOptions {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return {};
    const { abandonUndo, undoDrainTimeout } = parsed as Record<string, unknown>;
    return {
      abandonUndo: abandonUndo === true,
      ...(typeof undoDrainTimeout === "number"
        ? { undoDrainTimeout: undoDrainTimeout as Milliseconds }
        : {}),
    };
  } catch {
    return {};
  }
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
  const job = await surface.leases.claimErasure(opened.jobId, RUNNER_LEASE);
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
  const report = reported(
    scope,
    { jobId: job.jobId, status: EraseStatus.Completed },
    { progress, census: found, kept },
  );
  if (!(await surface.leases.finishErasure(job, JSON.stringify(report))))
    throw new ErasureError("another instance took this erasure over: call it again for its report");
  return report;
}

/**
 * The recovery sweep's look at the erasures nobody runs (#1471): every unfinished job whose runner's lease is
 * over is taken and finished with the options it was opened with, from the progress it saved — the same report
 * as if the first instance had finished it. A job of another selector kind that this build does not run is left.
 * The number of jobs this call took.
 */
export async function resumedErasures(surface: EraseSurface, limit = 20): Promise<number> {
  let taken = 0;
  for (const job of await surface.leases.unfinishedErasures(limit)) {
    if (job.selector.kind === ErasureKind.Actor) {
      // an actor request is finished by an instance that holds the key it was sealed under; the others leave it
      if (surface.keyring === undefined) continue;
      try {
        if ((await actorJobRun(surface, job)).status !== EraseStatus.Running) taken += 1;
      } catch (error) {
        // a job this instance's key cannot open is left to one whose key can: it never stops the others
        if (!(error instanceof ErasureError)) throw error;
      }
      continue;
    }
    // one look at the undos, never a wait: the sweep goes on, and the next look finds them drained
    const options = { ...optionsOfJob(job.options), undoDrainTimeout: 0 as Milliseconds };
    const report = await jobRun(surface, job, job.selector, options);
    if (report.status !== EraseStatus.Running) taken += 1;
  }
  return taken;
}
