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
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { frameworkPackageJson } from "../package-json.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import type { PauseTally } from "../pause/pause-tally.js";
import { BuildStatus, UNATTESTED_BUILD, type StartedBuild } from "../manifest/build-status.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";
import { pauseTallyOn } from "./pause-metrics.js";
import { counterOf, metricsObserverOf, unknownCostTallyOf } from "./metrics-observer.js";
import { executionMetersOn } from "./execution-figures.js";
import type { ExpectationRecorderParts } from "../application/expectation-reservoir.js";
import { HeldLeaseTally } from "./held-lease-tally.js";
import { heldGaugesOf } from "./held-metrics.js";
import type { CallMeters } from "./call-meters.js";
import type { ChannelInboundReport } from "./channel-metrics.js";
import { channelInboundOn } from "./channel-meters.js";
import { modelGaugesOf, type BreakerReading } from "./model-gauges.js";
import { countUsageOfCurrentStep, modelMetersOn } from "./model-metrics.js";
import { ragMetersOn } from "./rag-metrics.js";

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
  /** The root queue (#1614): its queued roots and the longest wait are gauges. */
  readonly rootQueue: Pick<RootExecutionQueueRepository, "countByStatus">;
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
  /** What the provider, RAG and channel metrics are bounded by and read (#1612); absent: none declared. */
  readonly declared?: DeclaredForMetrics | undefined;
}

/** What the application declares that the provider and channel metrics are bounded by or read (#1612). */
export interface DeclaredForMetrics {
  /** Its models: primary, fallback and those of the active profile; any other string is `other`. */
  readonly models: ReadonlySet<string>;
  /** Its `@Channel` names: any other inbound channel is `unknown`. */
  readonly channels: ReadonlySet<string>;
  /** Its providers' breakers, read from the shared store at collection. */
  readonly breakers: readonly BreakerReading[];
  /** The calls waiting in each provider's queue now. */
  readonly waiting: () => ReadonlyMap<string, number>;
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
  const oldest = gaugeOf(meter, METRICS.childrenOldestQueued);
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

/** The cluster's queued roots (#1614): one store read per collection; a failed read reports none of them. */
function rootGaugesOf(meter: Meter, sources: MetricSources): Registration {
  const queued = gaugeOf(meter, METRICS.rootsQueued);
  const oldest = gaugeOf(meter, METRICS.rootsOldestQueued);
  let isFailing = false;
  const callback: BatchObservableCallback = async (result) => {
    try {
      const depth = await sources.rootQueue.countByStatus();
      isFailing = false;
      const waitedFrom = depth.oldestQueuedAt?.getTime();
      const waited = waitedFrom === undefined ? 0 : sources.clock.now().getTime() - waitedFrom;
      result.observe(queued, depth.queued);
      result.observe(oldest, Math.max(0, waited) / 1000);
    } catch (error) {
      if (!isFailing) {
        const message = `the root queue could not be read for the metrics: ${String(error)}`;
        sources.log.warn("metrics.root-queue-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [queued, oldest] };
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
  /** Where an ended execution's figures and a soft-limit breach are recorded (#1550). */
  readonly executionMeters: Pick<ExpectationRecorderParts, "onEnded" | "onSoftLimit">;
  /** What the model, RAG and rerank code reports to (#1612). */
  readonly callMeters: CallMeters;
  /** Records an inbound event of a channel (#1612). */
  readonly channelInbound: (report: ChannelInboundReport) => void;
  /** Where what the hold policy did on its own is counted (#1552). */
  readonly holdPolicyActions: Counter;
  readonly #meter: Meter;
  readonly #registrations: readonly Registration[];

  constructor(sources: MetricSources) {
    this.#meter = sources.meterProvider.getMeter(METER_NAME, versionOf());
    const models = modelMetersOn(this.#meter, sources.log, sources.declared?.models ?? new Set());
    this.callMeters = { models, rag: ragMetersOn(this.#meter, sources.log), clock: sources.clock };
    this.channelInbound = channelInboundOn(
      this.#meter,
      sources.log,
      sources.declared?.channels ?? new Set(),
    );
    countUsageOfCurrentStep();
    this.observer = metricsObserverOf(this.#meter, models);
    this.executionMeters = executionMetersOn(this.#meter, sources.log);
    this.storeCallsTimedOut = counterOf(this.#meter, METRICS.storeCallsTimedOut);
    this.resumeSkippedNewerFormat = counterOf(this.#meter, METRICS.resumeSkippedNewerFormat);
    this.holdPolicyActions = counterOf(this.#meter, METRICS.holdPolicyActions);
    this.unknownCosts = unknownCostTallyOf(this.#meter, sources.log);
    this.pauses = pauseTallyOn(this.#meter, sources.log);
    this.#registrations = [
      clusterGaugesOf(this.#meter, sources),
      rootGaugesOf(this.#meter, sources),
      noticeGaugesOf(this.#meter, sources),
      heldGaugesOf(this.#meter, sources),
      buildGaugeOf(this.#meter, sources),
      instanceGaugesOf(this.#meter, sources, this.heldLeases),
      ...modelGaugesOf(this.#meter, {
        waiting: sources.declared?.waiting ?? (() => new Map()),
        breakers: sources.declared?.breakers ?? [],
        log: sources.log,
      }),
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
