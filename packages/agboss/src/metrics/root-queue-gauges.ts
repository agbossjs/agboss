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
import { claimCodecsOf } from "../infrastructure/root-claim.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";
import { EXPERIMENT_METRICS } from "./metric-catalog-experiments.js";

/** What the root queue's gauges read (#1614). */
export interface RootQueueGaugeSources {
  readonly rootQueue: Pick<
    RootExecutionQueueRepository,
    "countByStatus" | "codecBlocked" | "queuedOfVariants" | "countActiveTenants"
  >;
  /** The child queue (#1616): the tenants it holds count beside the root queue's. */
  readonly queue?: Pick<ChildExecutionQueueRepository, "countActiveTenants"> | undefined;
  /** What this instance reads of a queued payload (#1689); absent: it skips none, and the gauge is 0. */
  readonly payloadCodec?: Parameters<typeof claimCodecsOf>[0];
  /** The roots this instance holds back since no store answered before they began (#1609). */
  readonly heldRoots?: { readonly held: number } | undefined;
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

/** How long the longest-waiting live root of a variant has waited, and the longest-waiting shadow, in seconds (#1665). */
async function variantsWaitOf({
  rootQueue,
  clock,
}: RootQueueGaugeSources): Promise<{ readonly live: number; readonly shadow: number }> {
  const now = clock.now().getTime();
  const queued = await rootQueue.queuedOfVariants();
  const longestOf = (isShadow: boolean): number => {
    const waits = queued
      .filter((one) => one.isShadowDryRun === isShadow)
      .map((one) => now - one.oldestQueuedAt.getTime());
    return Math.max(0, ...waits) / 1000;
  };
  return { live: longestOf(false), shadow: longestOf(true) };
}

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

/** How many queued roots no codec of this instance reads. */
async function skippedOf(sources: RootQueueGaugeSources): Promise<number> {
  const codecs = claimCodecsOf(sources.payloadCodec, sources.clock);
  if (codecs === undefined) return 0;
  return (await sources.rootQueue.codecBlocked?.(codecs, 0))?.count ?? 0;
}

/** The cluster's queued roots (#1614): one store read per collection; a failed read reports none of them. What this instance holds back needs no read. */
export function rootGaugesOf(meter: Meter, sources: RootQueueGaugeSources): RootQueueRegistration {
  const queued = gaugeOf(meter, METRICS.rootsQueued);
  const paused = gaugeOf(meter, METRICS.rootsPaused);
  const oldest = gaugeOf(meter, METRICS.rootsOldestQueued);
  const skipped = gaugeOf(meter, METRICS.rootsCodecSkipped);
  const ofVariants = gaugeOf(meter, EXPERIMENT_METRICS.oldestQueued);
  const shadows = gaugeOf(meter, EXPERIMENT_METRICS.shadowsQueued);
  const oldestShadow = gaugeOf(meter, EXPERIMENT_METRICS.shadowsOldestQueued);
  const tenants = gaugeOf(meter, METRICS.queueTenantsActive);
  const heldBack = gaugeOf(meter, METRICS.rootsHeldBack);
  let isFailing = false;
  const callback: BatchObservableCallback = async (result) => {
    result.observe(heldBack, sources.heldRoots?.held ?? 0);
    try {
      const depth = await sources.rootQueue.countByStatus();
      isFailing = false;
      const waitedFrom = depth.oldestQueuedAt?.getTime();
      const waited = waitedFrom === undefined ? 0 : sources.clock.now().getTime() - waitedFrom;
      result.observe(queued, depth.queued);
      result.observe(paused, depth.parked);
      result.observe(oldest, Math.max(0, waited) / 1000);
      result.observe(skipped, await skippedOf(sources));
      result.observe(shadows, depth.queuedShadows);
      const waits = await variantsWaitOf(sources);
      result.observe(ofVariants, waits.live);
      result.observe(oldestShadow, waits.shadow);
      await observedTenants(result, tenants, sources);
    } catch (error) {
      if (!isFailing) {
        const message = `the root queue could not be read for the metrics: ${String(error)}`;
        sources.log.warn("metrics.root-queue-unreadable", message);
      }
      isFailing = true;
    }
  };
  const variants = [ofVariants, shadows, oldestShadow];
  return {
    callback,
    observables: [queued, paused, oldest, skipped, ...variants, tenants, heldBack],
  };
}
