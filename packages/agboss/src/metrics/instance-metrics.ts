import type {
  BatchObservableCallback,
  Counter,
  Meter,
  MeterProvider,
  Observable,
  ObservableGauge,
} from "@opentelemetry/api";
import type { StepCapacity } from "../app/step-slots.js";
import type { ExecutionObserver } from "../core/observer-hooks.js";
import type { UnknownCostTally } from "../core/observer-manager.js";
import type { ChildExecutionQueueRepository } from "../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../infrastructure/clock.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { frameworkPackageJson } from "../package-json.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import type { PauseTally } from "../pause/pause-tally.js";
import { BuildStatus, UNATTESTED_BUILD, type StartedBuild } from "../manifest/build-status.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";
import { pauseTallyOn } from "./pause-metrics.js";
import { counterOf, metricsObserverOf, unknownCostTallyOf } from "./metrics-observer.js";
import { executionFiguresOn, softLimitCounterOn } from "./execution-figures.js";
import type { EndedFigures } from "../application/expectation-reservoir.js";
import { HeldLeaseTally } from "./held-lease-tally.js";

/**
 * An application instance's metrics (#485), on the `Meter` of the `meterProvider` given to
 * `createApp` — loaded only then: the cluster's queued children (one `countByStatus()` per
 * collection, a batch callback), the instance's step slots and held leases (read at collection),
 * and its counters (a built-in observer). `onDestroy` removes the callbacks before the stores close:
 * a closed instance never reads a store.
 */

/** The meter's instrumentation scope: the framework, at its version. */
export const METER_NAME = "@agboss/core";

/** What the instance's metrics read. */
export interface MetricSources {
  readonly meterProvider: MeterProvider;
  readonly queue: ChildExecutionQueueRepository;
  /** The pause store: its mailboxes are counted at collection (#943). */
  readonly pauses: Pick<PausedExecutionRepository, "countNotices">;
  /** The lease store: the trees the framework holds are counted at collection (#1458). */
  readonly holds?: { readonly listFrameworkHolds: ExecutionLeaseRepository["listFrameworkHolds"] };
  readonly clock: Clock;
  readonly log: FrameworkLog;
  /** The instance's step slots; absent = no `maxConcurrentSteps`, no slot gauges. */
  readonly stepSlots?: StepCapacity | undefined;
  /** The build the instance runs (#1461); none = an unattested one. */
  readonly build?: StartedBuild | undefined;
}

/** The labels of the build gauge: the build's id, whether it is attested and — when it is not — why. */
export function buildLabelsOf(build: StartedBuild): Readonly<Record<string, string | boolean>> {
  const attested = build.status === BuildStatus.Attested;
  return {
    build_id: attested ? (build.buildId ?? "none") : "none",
    attested,
    ...(attested ? {} : { unattested_reason: build.reason ?? "not-attested" }),
  };
}

/** The build gauge: `1`, read at each collection, so a scrape always says which build runs. */
function buildGaugeOf(meter: Meter, sources: MetricSources): Registration {
  const gauge = gaugeOf(meter, METRICS.instanceBuild);
  const labels = buildLabelsOf(sources.build ?? UNATTESTED_BUILD);
  const callback: BatchObservableCallback = (result) => {
    result.observe(gauge, 1, labels);
  };
  return { callback, observables: [gauge] };
}

const versionOf = (): string => {
  const parsed = frameworkPackageJson();
  const version =
    typeof parsed === "object" && parsed !== null && "version" in parsed
      ? parsed.version
      : undefined;
  return typeof version === "string" ? version : "unknown";
};

const gaugeOf = (meter: Meter, spec: MetricSpec): ObservableGauge =>
  meter.createObservableGauge(spec.name, { unit: spec.unit, description: spec.description });

/** One batch callback and the instruments it observes. */
interface Registration {
  readonly callback: BatchObservableCallback;
  readonly observables: Observable[];
}

/** The cluster gauges: one store read per collection; a failed read reports none of them. */
function clusterGaugesOf(meter: Meter, sources: MetricSources): Registration {
  const queued = gaugeOf(meter, METRICS.childrenQueued);
  const running = gaugeOf(meter, METRICS.childrenRunning);
  const oldest = gaugeOf(meter, METRICS.oldestQueued);
  let isFailing = false;
  const callback: BatchObservableCallback = async (result) => {
    try {
      const depth = await sources.queue.countByStatus();
      isFailing = false;
      const waitedFrom = depth.oldestQueuedAt?.getTime();
      const waited = waitedFrom === undefined ? 0 : sources.clock.now().getTime() - waitedFrom;
      result.observe(queued, depth.queued);
      result.observe(running, depth.running);
      result.observe(oldest, Math.max(0, waited) / 1000);
    } catch (error) {
      if (!isFailing) {
        const message = `the child queue could not be read for the metrics: ${String(error)}`;
        sources.log.warn("metrics.child-queue-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [queued, running, oldest] };
}

/** The cluster's pause mailboxes: one store read per collection; a failed read reports none. */
function noticeGaugesOf(meter: Meter, sources: MetricSources): Registration {
  const waiting = gaugeOf(meter, METRICS.noticesWaiting);
  const dead = gaugeOf(meter, METRICS.noticesDead);
  let isFailing = false;
  const callback: BatchObservableCallback = async (result) => {
    try {
      const counts = await sources.pauses.countNotices();
      isFailing = false;
      result.observe(waiting, counts.live);
      result.observe(dead, counts.dead);
    } catch (error) {
      if (!isFailing) {
        const message = `the pause notices could not be counted for the metrics: ${String(error)}`;
        sources.log.warn("metrics.pause-notices-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [waiting, dead] };
}

/** The most held trees one collection counts: a page of this size, a few pages at most. */
const HELD_PAGE = 500;
const HELD_PAGES = 20;

/** The cluster's held trees (#1458): one store read per collection; a failed read reports none. */
function heldGaugeOf(meter: Meter, sources: MetricSources): Registration {
  const held = gaugeOf(meter, METRICS.heldExecutions);
  let isFailing = false;
  const callback: BatchObservableCallback = async (result) => {
    const { holds } = sources;
    if (holds === undefined) return;
    try {
      let count = 0;
      let after: string | undefined;
      for (let page = 0; page < HELD_PAGES; page += 1) {
        const found = await holds.listFrameworkHolds({ limit: HELD_PAGE, after });
        count += found.items.length;
        after = found.next;
        if (after === undefined) break;
      }
      isFailing = false;
      result.observe(held, count);
    } catch (error) {
      if (!isFailing) {
        const message = `the held executions could not be counted for the metrics: ${String(error)}`;
        sources.log.warn("metrics.held-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [held] };
}

/** The instance's own gauges: its held leases, and its step slots when it caps them. */
function instanceGaugesOf(
  meter: Meter,
  sources: MetricSources,
  heldLeases: HeldLeaseTally,
): Registration {
  const held = gaugeOf(meter, METRICS.leasesHeld);
  const slots = sources.stepSlots;
  if (slots === undefined) {
    const callback: BatchObservableCallback = (result) => {
      result.observe(held, heldLeases.held);
    };
    return { callback, observables: [held] };
  }
  const limit = gaugeOf(meter, METRICS.slotLimit);
  const busy = gaugeOf(meter, METRICS.slotsBusy);
  const free = gaugeOf(meter, METRICS.slotsFree);
  const waiting = gaugeOf(meter, METRICS.stepsWaiting);
  const callback: BatchObservableCallback = (result) => {
    result.observe(held, heldLeases.held);
    result.observe(limit, slots.maxConcurrentSteps);
    result.observe(busy, slots.busySlots());
    result.observe(free, slots.freeSlots());
    result.observe(waiting, slots.waitingSteps());
  };
  return { callback, observables: [held, limit, busy, free, waiting] };
}

/** An instance's metrics on its meter: its counting observer, and the end of its callbacks. */
export class InstanceMetrics {
  readonly observer: ExecutionObserver;
  /** Where the instance's held leases count themselves. */
  readonly heldLeases = new HeldLeaseTally();
  /** Where a pass counts the Unknown-cost entries it records, or fails to (#875). */
  readonly unknownCosts: UnknownCostTally;
  /** Where the pauses the instance changes are counted (#943). */
  readonly pauses: PauseTally;
  /** Where a store call given up at its bound is counted (#928). */
  readonly storeCallsTimedOut: Counter;
  /** Where an execution left to a newer build, for a snapshot format this one does not read, is counted (#1465). */
  readonly resumeSkippedNewerFormat: Counter;
  /** Where an ended execution's figures are recorded in the execution histograms (#1550). */
  readonly executionEnded: (ended: EndedFigures) => void;
  /** Where a soft-limit breach is counted (#1550). */
  readonly softLimitExceeded: (breach: { workflow: string; start: string; dimension: string }) => void;
  readonly #meter: Meter;
  readonly #registrations: readonly Registration[];

  constructor(sources: MetricSources) {
    this.#meter = sources.meterProvider.getMeter(METER_NAME, versionOf());
    this.observer = metricsObserverOf(this.#meter);
    this.executionEnded = executionFiguresOn(this.#meter, sources.log);
    this.softLimitExceeded = softLimitCounterOn(this.#meter, sources.log);
    this.storeCallsTimedOut = counterOf(this.#meter, METRICS.storeCallsTimedOut);
    this.resumeSkippedNewerFormat = counterOf(this.#meter, METRICS.resumeSkippedNewerFormat);
    this.unknownCosts = unknownCostTallyOf(this.#meter, sources.log);
    this.pauses = pauseTallyOn(this.#meter, sources.log);
    this.#registrations = [
      clusterGaugesOf(this.#meter, sources),
      noticeGaugesOf(this.#meter, sources),
      heldGaugeOf(this.#meter, sources),
      buildGaugeOf(this.#meter, sources),
      instanceGaugesOf(this.#meter, sources, this.heldLeases),
    ];
    for (const { callback, observables } of this.#registrations)
      this.#meter.addBatchObservableCallback(callback, observables);
  }

  /** At `app.close()`, before the stores close: no collection reads this instance again. */
  onDestroy(): void {
    for (const { callback, observables } of this.#registrations)
      this.#meter.removeBatchObservableCallback(callback, observables);
  }
}
