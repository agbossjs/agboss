import type { BatchObservableCallback, Meter, Observable } from "@opentelemetry/api";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ClusterWakeDemand } from "../infrastructure/wake-demand.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";

/** What the wake demand's gauges read (#786). */
export interface DemandGaugeSources {
  /** The application's whole demand, as `app.readClusterDemand()` reads it; absent: the gauges are never observed. */
  readonly demand?: (() => Promise<ClusterWakeDemand>) | undefined;
  readonly log: FrameworkLog;
}

/** The queue tier of the work: one until the tiers of #1616 split it. */
const TIER = "default";

/** The demand by the `queue` label: every source under exactly one, so the sum over the label is `totalWakeDemand`. */
export const demandByQueue = (demand: ClusterWakeDemand): Readonly<Record<string, number>> => ({
  roots: demand.unleasedRunningRoots + demand.unfinishedMoves + demand.queuedRoots,
  children: demand.queuedChildren + demand.unleasedRunningChildren,
  pauses: demand.duePauseActions,
  holds: demand.dueHoldActions,
  schedules: demand.dueSchedules,
  erasures: demand.unfinishedErasures,
});

/**
 * The unleased roots and the wake demand (#786): one read per collection for both. A read that fails observes neither — a
 * gap in the series, never a 0 an autoscaler would take for an idle cluster — and warns once per streak.
 */
export function demandGaugesOf(
  meter: Meter,
  sources: DemandGaugeSources,
): { readonly callback: BatchObservableCallback; readonly observables: Observable[] } {
  const gaugeOf = ({ name, unit, description }: MetricSpec) =>
    meter.createObservableGauge(name, { unit, description });
  const unleased = gaugeOf(METRICS.rootsUnleased);
  const wake = gaugeOf(METRICS.wakeDemand);
  let isFailing = false;
  const callback: BatchObservableCallback = async (result) => {
    if (sources.demand === undefined) return;
    try {
      const demand = await sources.demand();
      isFailing = false;
      result.observe(unleased, demand.unleasedRunningRoots);
      for (const [queue, count] of Object.entries(demandByQueue(demand)))
        result.observe(wake, count, { queue, tier: TIER });
    } catch (error) {
      if (!isFailing) {
        const message = `the wake demand could not be read for the metrics: ${String(error)}`;
        sources.log.warn("metrics.cluster-demand-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [unleased, wake] };
}
