import type { RunnableDeps } from "../experiments/runnable-watch.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import type { VariantNeeds } from "./canary.js";

/**
 * Whether live roots of a variant wait for its profile and no worker alive can run it (#1665, ADR-0048). A queue that stands still is no
 * proof — its workers may be busy, its tenant at its cap —: every worker has to have said it cannot (`mayRun`).
 */
export const variantAvailabilityOf =
  ({
    rootQueue,
    mayRun,
  }: {
    readonly rootQueue: Pick<RootExecutionQueueRepository, "queuedOfVariants">;
    readonly mayRun: (needs: VariantNeeds) => Promise<boolean>;
  }): NonNullable<RunnableDeps["isUnavailable"]> =>
  async (experimentId, { variantId, profile, buildId }) => {
    if (profile === undefined) return false;
    const isWaiting = (await rootQueue.queuedOfVariants()).some(
      (one) =>
        one.experimentId === experimentId && one.variantId === variantId && !one.isShadowDryRun,
    );
    return isWaiting && !(await mayRun({ profile, buildId }));
  };
