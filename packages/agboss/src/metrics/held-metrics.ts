import type {
  BatchObservableCallback,
  Meter,
  Observable,
  ObservableGauge,
} from "@opentelemetry/api";
import type { Clock } from "../infrastructure/clock.js";
import type {
  ExecutionLeaseRepository,
  HeldTree,
} from "../infrastructure/execution-lease.repository.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";

/**
 * The cluster's held trees as gauges (#1458, #1552): how many in all, how many per reason, and how long the oldest of
 * each reason has been held — one paged read of the lease store per collection, shared by the three. A reason with
 * no held tree reads 0 and an age of 0, so a dashboard's series never vanish. A failed read reports none of them.
 */

/** The most held trees one collection counts: a page of this size, a few pages at most. */
export const HELD_PAGE = 500;
export const HELD_PAGES = 20;

/** What the gauges read. */
export interface HeldMetricSources {
  readonly holds?: { readonly listFrameworkHolds: ExecutionLeaseRepository["listFrameworkHolds"] };
  readonly clock: Clock;
  readonly log: FrameworkLog;
}

/** One batch callback and the instruments it observes. */
export interface HeldRegistration {
  readonly callback: BatchObservableCallback;
  readonly observables: Observable[];
}

/** The count and the oldest hold of one reason. */
export interface HeldOfReason {
  count: number;
  /** The earliest `heldAt` (ms); `undefined` when none is held. */
  oldestHeldAt: number | undefined;
}

/** Every reason with nothing held yet. */
const emptyByReason = (): Map<HoldReason, HeldOfReason> =>
  new Map(
    Object.values(HoldReason).map((reason) => [reason, { count: 0, oldestHeldAt: undefined }]),
  );

/** The held trees of a listing, by reason. */
export function heldByReason(trees: readonly HeldTree[]): Map<HoldReason, HeldOfReason> {
  const byReason = emptyByReason();
  for (const { hold } of trees) {
    const of = byReason.get(hold.reason);
    // a store that hands out a word this build does not know (#1851) gives it no series: the total counts it
    if (of === undefined) continue;
    of.count += 1;
    if (of.oldestHeldAt === undefined || hold.heldAt < of.oldestHeldAt)
      of.oldestHeldAt = hold.heldAt;
  }
  return byReason;
}

const gaugeOf = (meter: Meter, spec: MetricSpec): ObservableGauge =>
  meter.createObservableGauge(spec.name, { unit: spec.unit, description: spec.description });

/** Every held tree, up to `HELD_PAGES` pages. */
async function heldTreesOf(
  holds: NonNullable<HeldMetricSources["holds"]>,
): Promise<readonly HeldTree[]> {
  const trees: HeldTree[] = [];
  let after: string | undefined;
  for (let page = 0; page < HELD_PAGES; page += 1) {
    const found = await holds.listFrameworkHolds({ limit: HELD_PAGE, after });
    trees.push(...found.items);
    after = found.next;
    if (after === undefined) break;
  }
  return trees;
}

/** The three held gauges. */
export function heldGaugesOf(meter: Meter, sources: HeldMetricSources): HeldRegistration {
  const held = gaugeOf(meter, METRICS.heldExecutions);
  const byReason = gaugeOf(meter, METRICS.heldExecutionsByReason);
  const oldest = gaugeOf(meter, METRICS.oldestHeldExecutionAge);
  let isFailing = false;
  const callback: BatchObservableCallback = async (result) => {
    const { holds } = sources;
    if (holds === undefined) return;
    try {
      const trees = await heldTreesOf(holds);
      const now = sources.clock.now().getTime();
      isFailing = false;
      result.observe(held, trees.length);
      for (const [reason, of] of heldByReason(trees)) {
        result.observe(byReason, of.count, { reason });
        const age = of.oldestHeldAt === undefined ? 0 : Math.max(0, now - of.oldestHeldAt) / 1000;
        result.observe(oldest, age, { reason });
      }
    } catch (error) {
      if (!isFailing) {
        const message = `the held executions could not be counted for the metrics: ${String(error)}`;
        sources.log.warn("metrics.held-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [held, byReason, oldest] };
}
