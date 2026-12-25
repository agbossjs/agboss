import { ErasureStatus, type ErasureJob } from "../infrastructure/execution-erasure.js";
import { seconds, type Milliseconds } from "../units/index.js";
import { isRecord, parsedJson } from "./erase-json.js";
import { progressOf } from "./erase-report.js";
import { ErasureError } from "./erase-scope.js";
import { RELEASED, save, type EraseSurface } from "./erase-surface.js";
import type { EraseOptions } from "./erase-types.js";

/** The options a request is run with (#1471): those it was opened with, and `abandonUndo` once a later call added it. */

/** `abandonUndo` asked for on a request that was open without it: kept in the job's progress. */
export interface AddedAbandon {
  readonly undoDrainTimeout?: number | undefined;
}

/** `abandonUndo` could not be added to an open request: another instance runs it. Nothing changed; ask again. */
export class ErasureAbandonNotKeptError extends ErasureError {
  static override readonly code: string = "erasure.abandon-not-kept";

  constructor(readonly jobId: string) {
    super(
      `request ${jobId} is open without abandonUndo and another instance runs it now: the option was not kept — ask again`,
    );
  }
}

/** The options a job keeps (JSON, no payload): what a resuming instance runs it with. */
export const optionsText = (options: EraseOptions): string =>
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

/** What the recovery sweep runs a job with. */
export function keptOptionsOf(job: ErasureJob): EraseOptions {
  const opened = optionsOfJob(job.options);
  const { abandon } = progressOf(job.state);
  if (abandon === undefined) return opened;
  const { undoDrainTimeout } = abandon;
  return {
    ...opened,
    abandonUndo: true,
    ...(undoDrainTimeout === undefined
      ? {}
      : { undoDrainTimeout: undoDrainTimeout as Milliseconds }),
  };
}

/** What a call runs a job with: its own options, and the job's `abandonUndo`, which no call takes back by leaving it out. */
export const calledOptionsOf = (job: ErasureJob, called: EraseOptions): EraseOptions => ({
  ...called,
  abandonUndo: called.abandonUndo === true || keptOptionsOf(job).abandonUndo === true,
});

/** How long adding an option may hold the job. */
const ADDING: Milliseconds = seconds(10);

/** Whether an undo may still be left to abandon: the request's own, in phase 1, or one of a fork it waits for (#1621). */
const hasUndoLeft = (job: ErasureJob): boolean =>
  job.status === ErasureStatus.Blocked ||
  (progressOf(job.state).forks ?? []).some((fork) => !fork.isErased);

/** Whether a call adds `abandonUndo` to the open request it found. */
export const isAbandonAdded = (opened: ErasureJob, called: EraseOptions): boolean =>
  called.abandonUndo === true && hasUndoLeft(opened) && keptOptionsOf(opened).abandonUndo !== true;

/**
 * The added `abandonUndo` kept with the request, so whoever runs it next goes by it: this instance may run no jobs at all
 * (an `Ingress`, which holds the runner lease for this one write), or die.
 */
export async function abandonAdded(
  surface: EraseSurface,
  opened: ErasureJob,
  called: EraseOptions,
): Promise<void> {
  const job = await surface.leases.claimErasure(opened.jobId, ADDING);
  if (job === undefined) throw new ErasureAbandonNotKeptError(opened.jobId);
  const abandon: AddedAbandon = { undoDrainTimeout: called.undoDrainTimeout };
  await save(surface, job, job.status, { ...progressOf(job.state), abandon }, RELEASED);
}
