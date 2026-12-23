import type { BatchObservableCallback, Meter, Observable } from "@opentelemetry/api";
import type { CircuitState } from "../models/circuit-breaker.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { METRICS } from "./metric-catalog.js";
import { CIRCUIT_STATES } from "./model-metric-specs.js";

/**
 * The provider gauges (#1612): the calls waiting in each provider's rate-limit queue on this instance,
 * and each breaker's state as the shared store holds it. A batch callback each, read at collection and
 * removed by `onDestroy` before the stores close.
 */

/** One breaker whose state is read from the shared `RateLimitRepository`. */
export interface BreakerReading {
  readonly provider: string;
  readonly state: () => Promise<CircuitState>;
}

/** What the gauges read. */
export interface ModelGaugeSources {
  /** The calls waiting for room now, by provider (`ProviderCalls.waitingByProvider`). */
  readonly waiting: () => ReadonlyMap<string, number>;
  readonly breakers: readonly BreakerReading[];
  readonly log: FrameworkLog;
}

/** One batch callback and the instruments it observes. */
export interface ModelGaugeRegistration {
  readonly callback: BatchObservableCallback;
  readonly observables: Observable[];
}

/** The calls waiting in each provider's queue: every provider with a gate, `0` when none waits. */
function waitingGaugeOf(meter: Meter, sources: ModelGaugeSources): ModelGaugeRegistration {
  const { name, unit, description } = METRICS.modelQueueWaiting;
  const gauge = meter.createObservableGauge(name, { unit, description });
  const callback: BatchObservableCallback = (result) => {
    for (const [provider, waiting] of sources.waiting())
      result.observe(gauge, waiting, { provider });
  };
  return { callback, observables: [gauge] };
}

/**
 * Each breaker as a state set: `1` for the state it is in and `0` for the other two, so `max` over the
 * instances is the cluster's. One failing read reports none of them (never a stale or a made-up point)
 * and is a warning once per streak of failures.
 */
function circuitGaugeOf(meter: Meter, sources: ModelGaugeSources): ModelGaugeRegistration {
  const { name, unit, description } = METRICS.modelCircuitState;
  const gauge = meter.createObservableGauge(name, { unit, description });
  let isFailing = false;
  const callback: BatchObservableCallback = async (result) => {
    try {
      const states = await Promise.all(
        sources.breakers.map(async (breaker) => [breaker.provider, await breaker.state()] as const),
      );
      isFailing = false;
      for (const [provider, current] of states)
        for (const state of CIRCUIT_STATES)
          result.observe(gauge, state === current ? 1 : 0, { provider, state });
    } catch (error) {
      if (!isFailing) {
        const message = `a circuit breaker could not be read for the metrics: ${String(error)}`;
        sources.log.warn("metrics.circuit-breaker-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [gauge] };
}

/** The gauges: the queue, and — when a provider has a breaker — its state. */
export function modelGaugesOf(
  meter: Meter,
  sources: ModelGaugeSources,
): readonly ModelGaugeRegistration[] {
  return [
    waitingGaugeOf(meter, sources),
    ...(sources.breakers.length === 0 ? [] : [circuitGaugeOf(meter, sources)]),
  ];
}
