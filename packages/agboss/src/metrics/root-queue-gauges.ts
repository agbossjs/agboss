import type {
  BatchObservableCallback,
  BatchObservableResult,
  Meter,
  Observable,
  ObservableGauge,
} from "@opentelemetry/api";
import type { ChildExecutionQueueRepository } from "../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { RootClaimCodecs } from "../infrastructure/root-claim.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";

/** What the root queue's gauges read (#1614). */
export interface RootQueueGaugeSources {
  readonly rootQueue: Pick<
    RootExecutionQueueRepository,
    "countByStatus" | "codecBlocked" | "countActiveTenants"
  >;
  /** The child queue (#1616): the tenants it holds count beside the root queue's. */
  readonly queue?: Pick<ChildExecutionQueueRepository, "countActiveTenants"> | undefined;
  /** What this instance reads of a queued payload (#1689); absent: it skips none, and the gauge is 0. */
  readonly codecs?: (() => RootClaimCodecs | undefined) | undefined;
  readonly clock: Clock;
  readonly log: FrameworkLog;
}

/** One batch callback and the instruments it observes. */
interface RootQueueRegistration {
  readonly callback: BatchObservableCallback;
  readonly observables: Observable[];
}

const gaugeOf = (meter: Meter, spec: MetricSpec): ObservableGauge =>
  meter.createObservableGauge(spec.name, { unit: spec.unit, description: spec.description });

/**
 * The tenants with a queued or running row (#1616): each store counts those of both its queues, so the larger answer is the
 * cluster's; `undefined` when no store has the read.
 */
async function observedTenants(
  result: BatchObservableResult,
  gauge: ObservableGauge,
  sources: RootQueueGaugeSources,
): Promise<void> {
  const counts = await Promise.all([
    sources.rootQueue.countActiveTenants?.(),
    sources.queue?.countActiveTenants?.(),
  ]);
  const known = counts.filter((count) => count !== undefined);
  if (known.length > 0) result.observe(gauge, Math.max(...known));
}

/** The cluster's queued roots (#1614): one store read per collection; a failed read reports none of them. */
export function rootGaugesOf(meter: Meter, sources: RootQueueGaugeSources): RootQueueRegistration {
  const queued = gaugeOf(meter, METRICS.rootsQueued);
  const oldest = gaugeOf(meter, METRICS.rootsOldestQueued);
  const skipped = gaugeOf(meter, METRICS.rootsCodecSkipped);
  const tenants = gaugeOf(meter, METRICS.queueTenantsActive);
  let isFailing = false;
  const callback: BatchObservableCallback = async (result) => {
    try {
      const depth = await sources.rootQueue.countByStatus();
      isFailing = false;
      const waitedFrom = depth.oldestQueuedAt?.getTime();
      const waited = waitedFrom === undefined ? 0 : sources.clock.now().getTime() - waitedFrom;
      result.observe(queued, depth.queued);
      result.observe(oldest, Math.max(0, waited) / 1000);
      const codecs = sources.codecs?.();
      const blocked =
        codecs === undefined ? undefined : await sources.rootQueue.codecBlocked?.(codecs, 0);
      result.observe(skipped, blocked?.count ?? 0);
      await observedTenants(result, tenants, sources);
    } catch (error) {
      if (!isFailing) {
        const message = `the root queue could not be read for the metrics: ${String(error)}`;
        sources.log.warn("metrics.root-queue-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [queued, oldest, skipped, tenants] };
}
