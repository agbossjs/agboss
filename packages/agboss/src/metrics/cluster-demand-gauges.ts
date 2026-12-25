import type {
  BatchObservableCallback,
  BatchObservableResult,
  Meter,
  Observable,
} from "@opentelemetry/api";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ClusterWakeDemand } from "../infrastructure/wake-demand.js";
import type { UnclaimableRoots } from "../application/unclaimable-roots.js";
import type { RefusedWork } from "../infrastructure/wake-refusals.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";

/** What the wake demand's gauges read (#786). */
export interface DemandGaugeSources {
  /** The application's whole demand, as `app.readClusterDemand()` reads it; absent: the gauges are never observed. */
  readonly demand?: (() => Promise<ClusterWakeDemand>) | undefined;
  /** The queued roots no live worker takes; absent, or `undefined` when it is not known: its gauge is never observed. */
  readonly unclaimable?: (() => Promise<UnclaimableRoots | undefined>) | undefined;
  /** The work workers refused, by kind and reason; absent: its gauge is never observed. */
  readonly refused?: (() => Promise<readonly RefusedWork[]>) | undefined;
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

/** Warns once per streak of queued roots pinned to a build that does not exist: they wait for ever, and wake nobody. */
function unregisteredWarningOf(log: FrameworkLog): (count: number) => void {
  let isTold = false;
  return (count) => {
    if (count > 0 && !isTold)
      log.warn(
        "roots.pinned-build-unregistered",
        `${String(count)} queued execution(s) are pinned to a build this application never registered: no worker takes them and none is started for them — deploy that build, or cancel them`,
      );
    isTold = count > 0;
  };
}

/** What the gauges read of the cluster. */
export type DemandReads = Pick<DemandGaugeSources, "demand" | "unclaimable" | "refused">;

/**
 * The unleased roots, the schedules that are due and the wake demand (#786): one read per collection. A read that fails observes none — a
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
  const pinned = gaugeOf(METRICS.rootsUnclaimable);
  const due = gaugeOf(METRICS.schedulesDue);
  const refused = gaugeOf(METRICS.workRefused);
  const toldOf = unregisteredWarningOf(sources.log);
  let isFailing = false;
  let isTruncated = false;
  /** What waits and wakes nobody. */
  const observeWaiting = async (result: BatchObservableResult): Promise<void> => {
    for (const { kind, reason, count } of (await sources.refused?.()) ?? [])
      result.observe(refused, count, { kind, reason });
    const roots = await sources.unclaimable?.();
    if (roots === undefined) return;
    for (const state of ["unregistered", "offline"] as const)
      result.observe(pinned, roots[state], { state });
    toldOf(roots.unregistered);
  };
  const callback: BatchObservableCallback = async (result) => {
    if (sources.demand === undefined) return;
    try {
      const demand = await sources.demand();
      isFailing = false;
      if (demand.isTruncated === true && !isTruncated) {
        sources.log.warn(
          "metrics.wake-demand-truncated",
          "the wake demand scan reached childDemandMaxRoots: totalWakeDemand is fail-closed (>= 1) — raise childDemandMaxRoots or investigate backlog",
        );
      }
      isTruncated = demand.isTruncated === true;
      result.observe(unleased, demand.unleasedRunningRoots);
      result.observe(due, demand.dueSchedules);
      for (const [queue, count] of Object.entries(demandByQueue(demand)))
        result.observe(wake, count, { queue, tier: TIER });
      await observeWaiting(result);
    } catch (error) {
      if (!isFailing) {
        const message = `the wake demand could not be read for the metrics: ${String(error)}`;
        sources.log.warn("metrics.cluster-demand-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [unleased, wake, due, pinned, refused] };
}
