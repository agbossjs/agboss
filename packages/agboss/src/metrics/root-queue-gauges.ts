import type {
  BatchObservableCallback,
  Meter,
  Observable,
  ObservableGauge,
} from "@opentelemetry/api";
import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { claimCodecsOf } from "../infrastructure/root-claim.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";

/** What the root queue's gauges read (#1614). */
export interface RootQueueGaugeSources {
  readonly rootQueue: Pick<RootExecutionQueueRepository, "countByStatus" | "codecBlocked">;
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

/** How many queued roots no codec of this instance reads. */
async function skippedOf(sources: RootQueueGaugeSources): Promise<number> {
  const codecs = claimCodecsOf(sources.payloadCodec, sources.clock);
  if (codecs === undefined) return 0;
  return (await sources.rootQueue.codecBlocked?.(codecs, 0))?.count ?? 0;
}

/** The cluster's queued roots (#1614): one store read per collection; a failed read reports none of them. What this instance holds back needs no read. */
export function rootGaugesOf(meter: Meter, sources: RootQueueGaugeSources): RootQueueRegistration {
  const queued = gaugeOf(meter, METRICS.rootsQueued);
  const oldest = gaugeOf(meter, METRICS.rootsOldestQueued);
  const skipped = gaugeOf(meter, METRICS.rootsCodecSkipped);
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
      result.observe(oldest, Math.max(0, waited) / 1000);
      result.observe(skipped, await skippedOf(sources));
    } catch (error) {
      if (!isFailing) {
        const message = `the root queue could not be read for the metrics: ${String(error)}`;
        sources.log.warn("metrics.root-queue-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [queued, oldest, skipped, heldBack] };
}
