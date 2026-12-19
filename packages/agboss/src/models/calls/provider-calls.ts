import type { Clock } from "../../infrastructure/clock.js";
import type { RateLimitRepository } from "../../infrastructure/rate-limit.repository.js";
import { CircuitBreaker, type CircuitTransition } from "../circuit-breaker.js";
import type { CircuitBreakerPolicy } from "../circuit-breaker-policy.js";
import type { RateLimitPolicy } from "../policies/rate-limit-policy.js";
import { ProviderGate } from "./provider-gate.js";
import type { CallMeters } from "../../metrics/call-meters.js";

/**
 * What the model calls of one application instance share (#266): its `RateLimitRepository` and
 * `Clock` — where every provider's rate-limit state, 429 pause and circuit breaker live — and one
 * gate per provider (its tenant-fair queue and AIMD level are per instance).
 */
export class ProviderCalls {
  readonly #gates = new Map<string, ProviderGate>();
  readonly #listeners = new Set<(provider: string, transition: CircuitTransition) => void>();
  #meters: CallMeters | undefined;

  constructor(
    readonly rateLimits: RateLimitRepository,
    readonly clock: Clock,
  ) {}

  /** The instance's meters (#1612); none without a `meterProvider`: no call is counted. */
  get meters(): CallMeters | undefined {
    return this.#meters;
  }

  /** Counts the calls and the waits of this instance on `meters` (a gate already made reads them as they are set). */
  attachMeters(meters: CallMeters): void {
    this.#meters = meters;
  }

  /** The calls waiting for room in each provider's queue now, by provider (#1612). */
  waitingByProvider(): ReadonlyMap<string, number> {
    return new Map([...this.#gates].map(([provider, gate]) => [provider, gate.waitingCount()]));
  }

  /** The provider's gate; none without `rateLimitPolicy` (no limit). */
  gateOf(provider: string, policy: RateLimitPolicy | undefined): ProviderGate | undefined {
    if (policy === undefined) return undefined;
    const known = this.#gates.get(provider);
    if (known !== undefined) return known;
    const gate = new ProviderGate({
      provider,
      policy,
      rateLimits: this.rateLimits,
      clock: this.clock,
      meters: () => this.#meters?.models,
    });
    this.#gates.set(provider, gate);
    return gate;
  }

  /** Tells `listener` of every state change of every breaker of this instance (`onCircuitStateChange`). */
  observe(listener: (provider: string, transition: CircuitTransition) => void): void {
    this.#listeners.add(listener);
  }

  /** The provider's breaker: its state in the repository, so every breaker of it agrees. */
  breakerOf(provider: string, policy: CircuitBreakerPolicy): CircuitBreaker {
    return new CircuitBreaker(provider, policy, {
      rateLimits: this.rateLimits,
      clock: this.clock,
      onTransition: (transition) => {
        for (const listener of this.#listeners) listener(provider, transition);
      },
    });
  }
}

const byRepository = new WeakMap<RateLimitRepository, ProviderCalls>();

/** The calls of the instance whose repository this is: one per instance, every workflow shares it. */
export function providerCallsOf(rateLimits: RateLimitRepository, clock: Clock): ProviderCalls {
  const known = byRepository.get(rateLimits);
  if (known !== undefined) return known;
  const calls = new ProviderCalls(rateLimits, clock);
  byRepository.set(rateLimits, calls);
  return calls;
}
