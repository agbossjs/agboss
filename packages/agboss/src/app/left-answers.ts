import { PauseResolution, PauseStatus } from "../infrastructure/paused-execution.repository.js";
import { readingGraphOf } from "../run/run-budgets.js";
import { livePauseOf, waitingInterruptsOf } from "../run/waiting-pauses.js";
import type { AppDeps } from "./app-deps.js";
import { closedUntaken } from "./tree-end-pauses.js";
import type { TreeRun } from "./tree-resume.js";

/**
 * The answers of a resting tree that no step is left to take (#786): a branch was withdrawn while its answer was being
 * recorded, the tree went on and rests at another pause. Such a pause is `Resolved` for as long as the tree lives, and an
 * autoscaler would keep a worker for it. The caller holds the tree's lease and found nothing to take; every `Resolved`
 * pause no waiting interrupt names is closed *not taken*, as a cancel closes one, its answer kept and its channel told.
 * A checkpoint that shows no waiting interrupt at all proves nothing of an answer (it may be gone): nothing is closed.
 */
export async function closeLeftAnswers(deps: AppDeps, tree: TreeRun, at: Date): Promise<void> {
  if (deps.pause === undefined) return;
  const interrupts = await waitingInterruptsOf(readingGraphOf(deps), tree);
  if (interrupts.length === 0) return;
  const records = await deps.pause.pauses.findAllByTenantIdAndRootExecutionId(
    tree.tenantId,
    tree.runId,
  );
  const byId = new Map(records.map((record) => [record.pauseId, record]));
  // an interrupt keeps the first id of a reassigned approval (#946): the live one is what it waits for
  const waited = new Set(interrupts.map(({ pauseId }) => livePauseOf(byId, pauseId)?.pauseId));
  for (const pause of records)
    if (pause.status === PauseStatus.Resolved && !waited.has(pause.pauseId))
      await closedUntaken(deps.pause, pause, { resolution: PauseResolution.Cancelled, at });
}
