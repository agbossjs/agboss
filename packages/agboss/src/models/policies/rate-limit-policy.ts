import { ConfigError } from "../../core/error-families/config-errors.js";
import type { TenantContext } from "../../flow/context/tenant-context.js";
/**
 * `rateLimitPolicy` of a `@ModelProvider` (#266): one limit for the provider's calls, shared by every
 * execution, tenant, parallel branch and application instance — its slots and windows are kept in
 * the application's `RateLimitRepository` (#265). A call without room waits.
 */

/** How a provider's queue shares free slots between the tenants waiting for one (S58, S60). */
export enum QueueBalancingStrategy {
  /** A free slot goes round-robin between the waiting tenants, FIFO inside one (the default, S34). */
  TenantRoundRobin = "tenant-round-robin",
  /** A free slot goes to the waiting tenant with the fewest calls in flight (ties: round-robin). */
  TenantLeastInFlight = "tenant-least-in-flight",
  /** Round-robin where a tenant of weight n gets up to n slots per round (its `tenantWeight`, S60). */
  TenantWeighted = "tenant-weighted",
  /** One queue in arrival order, no split by tenant. */
  Fifo = "fifo",
}

/** The per-minute caps: calls counted when they start, tokens from the real usage after each call. */
export interface PerMinuteLimits {
  readonly calls?: number;
  readonly tokens?: number;
}

/**
 * When the calls of a shadow experiment (#1665) are shed, so they never take the room of live ones: parts of the limits, from 0
 * to 1. A 429 sheds them whatever these say.
 */
export interface ShadowShedding {
  /** Shed once this part of `maxConcurrentCalls` is in flight; default `0.8`. */
  readonly atConcurrency: number;
  /** Shed once less than this part of a per-minute limit is left; default `0.2`. */
  readonly belowHeadroom: number;
}

/** `RateLimitPolicy.of({ … })`: at least one limit. */
export interface RateLimitOptions<TTenant extends TenantContext = TenantContext> {
  /** Calls in flight at once on this provider, across every instance. */
  readonly maxConcurrentCalls?: number;
  readonly perMinute?: PerMinuteLimits;
  /** How waiting tenants share a free slot; default `TenantRoundRobin`. */
  readonly balancing?: QueueBalancingStrategy;
  /** When the calls of a shadow experiment give way; default at 80 % of the slots, below 20 % of a minute's limit. */
  readonly shadowShedding?: Partial<ShadowShedding>;
  /**
   * A tenant's slots per round under `TenantWeighted`: an integer from 1 (`(tenant) => tenant.plan ===
   * "pro" ? 3 : 1`). Required with `TenantWeighted`, and allowed only with it.
   */
  readonly tenantWeight?: (tenant: TTenant) => number;
}

/** A provider's rate limit, checked: every limit a positive integer, the strategy set. */
export interface RateLimitPolicy {
  readonly maxConcurrentCalls: number | undefined;
  readonly perMinute: PerMinuteLimits;
  readonly balancing: QueueBalancingStrategy;
  readonly shadowShedding: ShadowShedding;
  /** A tenant's weight under `TenantWeighted`; none otherwise. */
  readonly tenantWeight: ((tenant: TenantContext) => number) | undefined;
}

function checkLimit(name: string, value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 1) {
    throw new ConfigError.RateLimitPolicy({
      message: `${name} must be an integer ≥ 1, got ${String(value)}`,
    });
  }
}

const SHED_AT_CONCURRENCY = 0.8;
const SHED_BELOW_HEADROOM = 0.2;

/** The shedding thresholds with their defaults: some room is always a shadow's (`atConcurrency > 0`, `belowHeadroom < 1`). */
function sheddingOf(given: Partial<ShadowShedding> = {}): ShadowShedding {
  const { atConcurrency = SHED_AT_CONCURRENCY, belowHeadroom = SHED_BELOW_HEADROOM } = given;
  if (!(atConcurrency > 0 && atConcurrency <= 1))
    throw new ConfigError.RateLimitPolicy({
      message: `shadowShedding.atConcurrency must be above 0 and at most 1, got ${String(atConcurrency)}`,
    });
  if (!(belowHeadroom >= 0 && belowHeadroom < 1))
    throw new ConfigError.RateLimitPolicy({
      message: `shadowShedding.belowHeadroom must be from 0 to below 1, got ${String(belowHeadroom)}`,
    });
  return Object.freeze({ atConcurrency, belowHeadroom });
}

/** `TenantWeighted` and `tenantWeight` go together: one without the other is a mistake. */
function checkWeight(balancing: QueueBalancingStrategy, hasWeight: boolean): void {
  const weighted = balancing === QueueBalancingStrategy.TenantWeighted;
  if (weighted && !hasWeight)
    throw new ConfigError.RateLimitPolicy({
      message: "QueueBalancingStrategy.TenantWeighted needs tenantWeight: (tenant) => number",
    });
  if (!weighted && hasWeight)
    throw new ConfigError.RateLimitPolicy({
      message: "tenantWeight is read only with QueueBalancingStrategy.TenantWeighted",
    });
}

export const RateLimitPolicy = {
  /**
   * `RateLimitPolicy.of({ maxConcurrentCalls: 20, perMinute: { calls: 500, tokens: 400_000 } })` —
   * set it per the provider plan; without a policy a provider has no limit.
   */
  of<TTenant extends TenantContext = TenantContext>(
    options: RateLimitOptions<TTenant>,
  ): RateLimitPolicy {
    const perMinute = options.perMinute ?? {};
    checkLimit("maxConcurrentCalls", options.maxConcurrentCalls);
    checkLimit("perMinute.calls", perMinute.calls);
    checkLimit("perMinute.tokens", perMinute.tokens);
    const limits = [options.maxConcurrentCalls, perMinute.calls, perMinute.tokens];
    if (limits.every((limit) => limit === undefined)) {
      throw new ConfigError.RateLimitPolicy({
        message: "a rate limit needs maxConcurrentCalls or perMinute.calls / perMinute.tokens",
      });
    }
    const balancing = options.balancing ?? QueueBalancingStrategy.TenantRoundRobin;
    checkWeight(balancing, options.tenantWeight !== undefined);
    return Object.freeze({
      maxConcurrentCalls: options.maxConcurrentCalls,
      perMinute: Object.freeze({ ...perMinute }),
      balancing,
      shadowShedding: sheddingOf(options.shadowShedding),
      tenantWeight: options.tenantWeight as RateLimitPolicy["tenantWeight"],
    });
  },
};
