import { SHADOW_LEASE } from "../app/queued-shadow.js";
import type { MirroredRoot } from "../app/root-routing.js";
import { storedQueuePayload } from "../app/root-queue-payload.js";
import type { ExperimentRouter, MirrorAssignment } from "../experiments/experiment-router.js";
import type { ShadowDropReason } from "../experiments/shadow-run.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { FrameworkLog } from "../infrastructure/logger.js";

/**
 * Mirrors accepted live roots into the shadow variants of a `ShadowMirror` experiment (#1665, ADR-0048): each one a root of its
 * own in the queue, marked `isShadowDryRun`, holding one of the experiment's `maxConcurrentShadows` slots from here to its end.
 * No live call waits for it, and nothing that goes wrong here reaches one.
 */

export interface ShadowDispatcherParts {
  readonly router: Pick<ExperimentRouter, "mirrors">;
  readonly infrastructure: Pick<
    Infrastructure,
    "rootQueue" | "rateLimits" | "clock" | "idGenerator"
  >;
  readonly log: FrameworkLog;
  readonly onDropped: (reason: ShadowDropReason) => void;
}

export interface ShadowDispatcher {
  /** Starts mirroring the root: returns at once. */
  readonly mirrored: (root: MirroredRoot) => void;
  /** Resolves once every mirroring begun is over. */
  readonly settled: () => Promise<void>;
}

/** The key of an experiment's shadow slots. */
export const shadowSlotsKeyOf = (experimentId: string): string =>
  `shadow-experiment:${experimentId}`;

/** Queues one shadow of `root`, or drops it when the experiment has as many as it may. */
async function queued(
  { infrastructure, onDropped }: ShadowDispatcherParts,
  { row, payload, seal, codec }: MirroredRoot,
  to: MirrorAssignment,
): Promise<void> {
  const { rootQueue, rateLimits, clock, idGenerator } = infrastructure;
  const { experimentId, variantId, profile, buildId, maxConcurrentShadows } = to;
  const key = shadowSlotsKeyOf(experimentId);
  const slot = await rateLimits.acquire(key, maxConcurrentShadows, SHADOW_LEASE);
  if (slot === undefined) {
    onDropped("max_concurrent");
    return;
  }
  try {
    const { tenantId, threadId, ownerId, workflow, start } = row;
    const site = { tenantId, threadId, ownerId, workflow, start };
    const executionId = idGenerator.newExecutionId();
    const shadow = { slot, sourceExecutionId: row.executionId };
    const stored = await storedQueuePayload(
      seal,
      { ...site, executionId },
      { ...payload, shadow },
      codec,
    );
    const outcome = await rootQueue.enqueue({
      ...{ ...site, executionId, experimentId, variantId, isShadowDryRun: true },
      ...{ payload: stored.text, payloadCodec: stored.codecId, targetProfile: profile },
      ...{ targetBuildId: buildId, status: ExecutionRecordStatus.Queued, queuedAt: clock.now() },
      ...{ buildId: row.buildId, snapshotHash: row.snapshotHash, buildSequence: row.buildSequence },
      tenantWeight: row.tenantWeight,
    });
    // an erasure that came between refuses the row: the slot is another shadow's
    if (outcome.kind !== "enqueued") await rateLimits.release(slot);
    else await rootQueue.notifyWorkAvailable?.();
  } catch (error) {
    await rateLimits.release(slot);
    throw error;
  }
}

export function shadowDispatcherOf(parts: ShadowDispatcherParts): ShadowDispatcher {
  const begun = new Set<Promise<void>>();
  const mirror = async (root: MirroredRoot): Promise<void> => {
    const { tenantId, executionId } = root.row;
    try {
      for (const to of await parts.router.mirrors(root.row)) await queued(parts, root, to);
    } catch (error) {
      parts.log.warn(
        "experiment.not-mirrored",
        `root ${executionId} could not be mirrored: ${String(error)}`,
        { executionId, tenantId },
      );
    }
  };
  return {
    mirrored: (root) => {
      const done = mirror(root).finally(() => begun.delete(done));
      begun.add(done);
    },
    settled: async () => {
      await Promise.all(begun);
    },
  };
}
