import { applicationDemandOf, applicationUnclaimableOf } from "./cluster-demand.js";
import { providerCallsOf } from "../models/calls/provider-calls.js";
import type { ApplicationContainer, ContainerOptions } from "../components/container/container.js";
import type { ExecutionObserver } from "../core/observer-hooks.js";
import {
  ExecutionObserverManager,
  type ObserverFailure,
  type UnknownCostTally,
} from "../core/observer-manager.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { resolveListed } from "./application-container.js";
import type { AssembledApplication } from "./assemble.js";
import type { PauseTally } from "../pause/pause-tally.js";
import type { MeterProvider } from "@opentelemetry/api";
import type { ExpectationRecorderParts } from "./expectation-reservoir.js";
import type { StepCapacity } from "../app/step-slots.js";
import { leasingOf, type Infrastructure } from "../infrastructure/contracts.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { StartedBuild } from "../manifest/build-status.js";
import type { DeclaredForMetrics, InstanceMetrics } from "../metrics/instance-metrics.js";
import { auditLogWriterOf, type AuditLogWriter } from "../app/execution-leases.js";
import type { HoldPolicyActionRecord } from "./hold-policy-look.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import { executionControlOf } from "../app/execution-control.js";
import { componentOf } from "../components/metadata.js";
import type { CallMeters } from "../metrics/call-meters.js";
import type { ChannelInboundReport } from "../metrics/channel-metrics.js";
import type { ScheduleMeters } from "../metrics/schedule-meters.js";
import { modelProviderOf } from "../models/model-provider.decorator.js";
import { observabilityFactsOf, providerClassesOf } from "./observability-facts.js";
import { streamRecordingOf } from "./stream-recording-setup.js";
import type { StreamRecording } from "../app/stream-recording.js";
import type { QuotaSkip } from "../app/remote/queue-fairness-wiring.js";
import { countedBy } from "./metric-callbacks.js";

/**
 * The observers of an application instance (#261): `@Application({ observers })` only, one instance
 * each from its container, one manager for every workflow — child executions included. A hook that
 * throws is a warning in the application's log (`observer.failed`); the execution goes on.
 */

/** A failing hook, as a warning in the log. */
const failureLoggedTo =
  (log: FrameworkLog): ObserverFailure =>
  (observer, hook, error) => {
    const message = error instanceof Error ? error.message : String(error);
    log.warn("observer.failed", `${observer}.${hook} threw: ${message}`);
  };

/** Observers of an instance besides the application's (a test's call recorder, #262). */
export interface ObserverSeams {
  readonly observers?: readonly ExecutionObserver[];
}

/** What an instance's metrics read, and where its created parts are kept (their `onDestroy`). */
export interface MeteredParts {
  readonly infrastructure: Infrastructure;
  readonly log: FrameworkLog;
  readonly instance: {
    readonly stepSlots?: StepCapacity | undefined;
    /** Where the metrics' pause tally is attached (#943). */
    readonly notices?: { readonly tallyTo: (tally: PauseTally) => void };
  };
  readonly created: unknown[];
  /** The build the instance runs (#1461): the metrics tell which. */
  readonly build?: StartedBuild | undefined;
  /** Whose workflows the wake demand is about (#786). */
  readonly assembled?: Pick<AssembledApplication, "workflows"> | undefined;
}

/** What an instance's observers and audit log are made of. */
export interface ObservedParts extends MeteredParts {
  readonly assembled: AssembledApplication;
  readonly shared: ApplicationContainer;
  readonly seams: ObserverSeams;
  /** The application's PII observability mask. */
  readonly mask: ObservabilityMask;
}

/**
 * The instance's observer manager — its metrics' observer first when it is given a meter provider
 * (#485) — and its audit log (#501), where its held leases count themselves.
 */
export async function observersOf(
  parts: ObservedParts,
  options: ContainerOptions,
  { meterProvider }: { readonly meterProvider?: MeterProvider | undefined },
): Promise<{
  readonly observer: ExecutionObserverManager;
  readonly auditLog: AuditLogWriter;
  /** What records the execution streams (#1613); none unless the application opted in. */
  readonly streamRecording: StreamRecording | undefined;
  /** Counts an execution left to a newer build for its snapshot's format (#1465); none without a meter provider. */
  readonly onNewerFormat: (() => void) | undefined;
  /** Where an ended execution's figures and a soft-limit breach are counted (#1550); none without a meter provider. */
  readonly expectationMeters: Pick<ExpectationRecorderParts, "onEnded" | "onSoftLimit">;
  /** Counts what the hold policy did on its own (#1552); none without a meter provider. */
  readonly onHoldPolicyAction: ((record: HoldPolicyActionRecord) => void) | undefined;
  /** Counts a claim a tenant's cap skipped (#1616, `agboss.instance.queue.quota_skips`); none without a meter provider. */
  readonly onQuotaSkip: ((skip: QuotaSkip) => void) | undefined;
  /** Records an inbound event of a channel (#1612); none without a meter provider. */
  readonly onChannelInbound: ((report: ChannelInboundReport) => void) | undefined;
  /** Where the slots of the schedules are counted (#1615); none without a meter provider. */
  readonly scheduleMeters: ScheduleMeters | undefined;
}> {
  const { assembled, shared, log, seams, mask, infrastructure } = parts;
  const { calls, metrics, meters, onChannelInbound } = await meteredCallsOf(meterProvider, parts);
  // from now on a store call that times out is logged and counted (#928)
  shared.bounds?.attach(log, metrics?.storeCallsTimedOut);
  const framework = await frameworkObserversOf(parts);
  const builtIn = {
    observers: [...(metrics === undefined ? [] : [metrics.observer]), ...framework.observers],
    unknownCosts: metrics?.unknownCosts,
    meters,
  };
  const observer = observerManagerOf(assembled, shared, options, log, seams, builtIn);
  const heldLeases = metrics?.heldLeases;
  // a provider's breaker changing state is the application's event (#1313)
  calls.observe((provider, change) => {
    void observer.onCircuitStateChange({ provider, ...change, at: infrastructure.clock.now() });
  });
  return {
    observer,
    streamRecording: framework.streamRecording,
    auditLog: auditLogWriterOf(infrastructure, { observer, mask, log, heldLeases }),
    expectationMeters: metrics === undefined ? {} : metrics.executionMeters,
    onChannelInbound,
    scheduleMeters: metrics?.schedules,
    ...countedBy(metrics),
  };
}

/**
 * The instance's metrics on `meterProvider` (#485) — loaded only when the app is given one (the
 * root import keeps the option's type); kept with its created parts, so `app.close()` ends them.
 */
export async function instanceMetricsOf(
  meterProvider: MeterProvider | undefined,
  { infrastructure, log, instance, created, build, assembled }: MeteredParts,
  declared?: DeclaredForMetrics,
): Promise<InstanceMetrics | undefined> {
  if (meterProvider === undefined) return undefined;
  const { InstanceMetrics: Metrics } = await lazyLoad(import("../metrics/instance-metrics.js"));
  const { childQueue: queue, rootQueue, clock } = infrastructure;
  const metrics = new Metrics({
    ...{ meterProvider, queue, rootQueue, clock, log },
    payloadCodec: infrastructure.payloadCodec,
    pauses: infrastructure.pausedExecutions,
    holds: infrastructure.executionLeases,
    outboundCalls: infrastructure.outboundCalls,
    demand: applicationDemandOf(infrastructure, assembled),
    unclaimable: applicationUnclaimableOf(infrastructure),
    refused: async () => (await leasingOf(infrastructure).repository.countRefusedWork?.()) ?? [],
    stepSlots: instance.stepSlots,
    build,
    declared,
  });
  created.push(metrics);
  instance.notices?.tallyTo(metrics.pauses);
  return metrics;
}

/**
 * The framework's own observers, called before the application's: the A2A task projection (#807), when it exposes an
 * endpoint, and the execution stream's (#1613), when it records — with what that records with.
 */
async function frameworkObserversOf(parts: ObservedParts): Promise<{
  readonly observers: readonly ExecutionObserver[];
  readonly streamRecording: StreamRecording | undefined;
}> {
  const projection = await a2aTaskProjectionOf(parts);
  const streamed = await streamRecordingOf(parts.assembled, parts.infrastructure, parts.log);
  return {
    observers: [...projection, ...(streamed === undefined ? [] : [streamed.observer])],
    streamRecording: streamed?.recording,
  };
}

/**
 * The A2A task projection (#807), when the application exposes an `@A2AEndpoint` — loaded only then:
 * the framework's own observer, called first and unmasked (it keeps the pauses' masked asks as the
 * execution lists them, and a finish's output as the caller gets it).
 */
async function a2aTaskProjectionOf(parts: ObservedParts): Promise<readonly ExecutionObserver[]> {
  const serves = parts.assembled.endpoints.some((cls) => componentOf(cls)?.kind === "a2a-endpoint");
  if (!serves) return [];
  const { A2ATaskProjection } = await lazyLoad(import("../a2a/tasks/a2a-task-projection.js"));
  const { a2aTasks: tasks, clock } = parts.infrastructure;
  // the instance's trees by id, remembered by its infrastructure once its app is composed
  const control = () => executionControlOf(parts.infrastructure);
  return [new A2ATaskProjection({ tasks, clock, log: parts.log, control })];
}

/** The instance's provider calls and its metrics: the model calls and the gates count on its meters (#1612). */
async function meteredCallsOf(meterProvider: MeterProvider | undefined, parts: ObservedParts) {
  const { assembled, infrastructure } = parts;
  const calls = providerCallsOf(infrastructure.rateLimits, infrastructure.clock);
  const declared = meterProvider === undefined ? undefined : declaredForMetricsOf(assembled, calls);
  const metrics = await instanceMetricsOf(meterProvider, parts, declared);
  if (metrics !== undefined) calls.attachMeters(metrics.callMeters);
  return {
    calls,
    metrics,
    meters: metrics?.callMeters,
    onChannelInbound: metrics?.channelInbound,
  };
}

/**
 * What the provider, RAG and channel metrics of an instance are bounded by and read (#1612): its declared
 * models and channels, its providers' breakers (their state is read from the shared store at collection)
 * and the calls waiting in its provider gates.
 */
function declaredForMetricsOf(
  assembled: AssembledApplication,
  calls: ReturnType<typeof providerCallsOf>,
): DeclaredForMetrics {
  const facts = observabilityFactsOf(assembled);
  const breakers = providerClassesOf(assembled).flatMap((cls) => {
    const options = modelProviderOf(cls);
    const policy = options.circuitBreakerPolicy;
    if (policy === undefined) return [];
    const breaker = calls.breakerOf(options.name, policy);
    return [{ provider: options.name, state: () => breaker.state() }];
  });
  return {
    models: new Set(facts.models),
    channels: new Set(facts.channels),
    breakers,
    waiting: () => calls.waitingByProvider(),
  };
}

/** The framework's own observers, and the instance's tally of Unknown-cost entries (#875). */
export interface BuiltInObservers {
  readonly observers?: readonly ExecutionObserver[];
  readonly unknownCosts?: UnknownCostTally | undefined;
  /** The instance's model, RAG and rerank meters (#1612). */
  readonly meters?: CallMeters | undefined;
}

/**
 * The manager of the application's observers, each created now (its hooks run with the others'),
 * after the framework's own (`builtIn`: the instance's metrics, the A2A task projection).
 */
export function observerManagerOf(
  assembled: AssembledApplication,
  application: ApplicationContainer,
  options: ContainerOptions,
  log: FrameworkLog,
  seams: ObserverSeams = {},
  builtIn: BuiltInObservers = {},
): ExecutionObserverManager {
  // each listed class is checked at assembly to implement observer hooks
  const observers = resolveListed(application, options, assembled.observers) as ExecutionObserver[];
  const all = [...observers, ...(seams.observers ?? [])];
  const { observers: framework = [], unknownCosts, meters } = builtIn;
  const failed = failureLoggedTo(log);
  return new ExecutionObserverManager(all, failed, undefined, framework, unknownCosts, meters);
}
