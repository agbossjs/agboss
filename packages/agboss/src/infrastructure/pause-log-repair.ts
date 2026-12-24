import { ExecutionError } from "../core/error-families/run-errors.js";
import type { PauseAnswerLog } from "./pause-answer-log.js";
import { logPauseNotTaken } from "./pause-answer-log.js";
import { logPauseAnswer, PauseResolution, PauseStatus, type PauseRecord } from "./pause-record.js";
import type { PausedExecutionRepository } from "./paused-execution.repository.js";

/**
 * Before a closed pause's record is removed by retention, its answer-log entry is written if a crash
 * lost it (#939, #910 I11): the log is complete even after a death between a close and its write.
 */

/** How many closed pauses one listing reads. */
export const REPAIR_PAGE = 1000;

/** Whether a closed record is an answer no step took (a cancel or a tree end that kept its answer). */
const isUntaken = (pause: PauseRecord): boolean =>
  pause.status === PauseStatus.Cancelled &&
  pause.answer !== undefined &&
  (pause.resolution === PauseResolution.Cancelled ||
    pause.resolution === PauseResolution.TreeEnded);

/** Writes the pause's entry; one already there is left as it is (the store ignores a second write). */
function repaired(log: PauseAnswerLog, pause: PauseRecord): Promise<void> {
  // a reassigned pause is the step's first question: the step's entry is its replacement's answer (#946)
  if (pause.resolution === PauseResolution.Reassigned) return Promise.resolve();
  if (isUntaken(pause)) return logPauseNotTaken(log, pause);
  const fallback =
    pause.status === PauseStatus.Cancelled ? PauseResolution.Cancelled : PauseResolution.Replied;
  // a channel's own decision of a reassigned send is stored `Replied`, its answer marked (#1197)
  const resolution =
    pause.resolution === PauseResolution.Replied && pause.answer?.byDelegate === true
      ? PauseResolution.Decided
      : (pause.resolution ?? fallback);
  return logPauseAnswer(log, pause, resolution);
}

/** Whether the write was refused because its tree is erased or being collected; any other failure is thrown. */
const isRefused = async (written: Promise<void>): Promise<boolean> => {
  try {
    await written;
    return false;
  } catch (error) {
    if (error instanceof ExecutionError.Erased) return true;
    throw error;
  }
};

const earliest = (cutoff: Date, { resolvedAt }: PauseRecord): Date =>
  resolvedAt !== undefined && resolvedAt < cutoff ? resolvedAt : cutoff;

/**
 * Writes the log entry of every closed pause the retention removes, then removes them: the store's
 * listing is read whole, page by page by its cursor — a backlog of any size, closed in one
 * millisecond or not — before the one removal, so no close goes before its entry is written. A
 * listing that fails removes nothing; the next sweep reads it again.
 *
 * An entry the log refuses because its tree is being collected or erased (#1689) keeps its pause: the pauses closed from that
 * moment on stay for the next sweep. A collection is called off while a pause is there; an erasure removes the pause itself.
 */
export async function removeClosedPauses(
  pauses: Pick<
    PausedExecutionRepository,
    "findClosedByResolvedAtBefore" | "deleteByResolvedAtBefore"
  >,
  log: PauseAnswerLog,
  cutoff: Date,
): Promise<void> {
  let after: string | undefined;
  let removedBefore = cutoff;
  do {
    const page = await pauses.findClosedByResolvedAtBefore(cutoff, REPAIR_PAGE, after);
    for (const pause of page.pauses) {
      if (await isRefused(repaired(log, pause))) removedBefore = earliest(removedBefore, pause);
    }
    after = page.next;
  } while (after !== undefined);
  await pauses.deleteByResolvedAtBefore(removedBefore);
}
