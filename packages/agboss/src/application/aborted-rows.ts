import type { ExperimentRecord } from "../experiments/record.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";

/** Whether the variant was aborted; one the experiment does not name, or of an experiment that is gone, is too. */
function isAborted(record: ExperimentRecord | undefined, variantId: string | undefined): boolean {
  const variant = record?.variants.find((one) => one.variantId === variantId);
  return variant === undefined || variant.status.startsWith("aborted");
}

/** Whether `row` is pinned for a variant that was aborted since the row was queued. Control's rows are pinned to nothing. */
export async function isOfAborted(
  { experiments }: Pick<Infrastructure, "experiments">,
  row: QueuedRootExecution,
): Promise<boolean> {
  const { experimentId, variantId, targetProfile, targetBuildId } = row;
  if (experimentId === undefined || (targetProfile ?? targetBuildId) === undefined) return false;
  return isAborted(await experiments.find(experimentId), variantId);
}

/**
 * Releases the roots that came into the queue for a variant after it was aborted and its roots were released: one routed just
 * before the abort and saved just after it, or one put back for a worker that died between the claim and the root's begin. No
 * instance of the variant may be left to claim them, so any worker does this at its sweep. How many were released or dropped.
 */
export async function releasedOfAborted({
  experiments,
  rootQueue,
}: Pick<Infrastructure, "experiments" | "rootQueue">): Promise<number> {
  const waiting = await rootQueue.queuedOfVariants();
  const pinned = waiting.filter((one) => (one.targetProfile ?? one.targetBuildId) !== undefined);
  let released = 0;
  for (const experimentId of new Set(pinned.map((one) => one.experimentId))) {
    const record = await experiments.find(experimentId);
    const variants = pinned.filter((one) => one.experimentId === experimentId);
    for (const variantId of new Set(variants.map((one) => one.variantId)))
      if (isAborted(record, variantId))
        released += await rootQueue.releasePinnedBuildForExperiment(experimentId, variantId);
  }
  return released;
}
