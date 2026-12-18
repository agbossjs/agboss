import { counter, histogram, labelledGauge, type MetricSpec } from "./metric-spec.js";

/** The model and embedding provider metrics (#1612); part of `METRICS`. */

/** The bounds, in seconds, of a model call's latency: 50 ms to 2 min. */
export const MODEL_DURATION_BUCKETS: readonly number[] = [
  0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
];
/** The bounds, in seconds, of a streamed call's time to its first content token. */
export const MODEL_TTFT_BUCKETS: readonly number[] = [0.05, 0.1, 0.2, 0.4, 0.8, 1.5, 3, 6, 15, 30];
/** The bounds, in seconds, of a call's wait for room in its provider's queue. */
export const MODEL_QUEUE_WAIT_BUCKETS: readonly number[] = [
  0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60,
];

/** What a model call was for, as `agboss.instance.models.calls` labels it. */
export const MODEL_OPERATIONS = [
  "agent",
  "router",
  "judge",
  "arbiter",
  "compaction",
  "guardrail",
  "reranker",
  "channel-interpreter",
  "pii-policy",
  "embeddings",
  "file-transcriber",
  "file-redactor",
] as const;
export type ModelOperation = (typeof MODEL_OPERATIONS)[number];

/** How a model call ended, as `agboss.instance.models.calls` labels it. */
export const MODEL_OUTCOMES = [
  "succeeded",
  "failed",
  "rate-limited",
  "timed-out",
  "circuit-open",
  "cancelled",
] as const;
export type ModelOutcome = (typeof MODEL_OUTCOMES)[number];

/** The billed token kinds of `agboss.instance.models.tokens`. */
export const TOKEN_KINDS = ["input", "output", "cache_read", "cache_write", "reasoning"] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

/** The states of a provider's breaker, as `agboss.cluster.models.circuit.state` labels them. */
export const CIRCUIT_STATES = ["closed", "open", "half-open"] as const;

export const MODEL_METRICS = {
  modelCalls: counter(
    "agboss.instance.models.calls",
    "{call}",
    "Model calls (chat, streamed chat, decisions, embeddings) that ended on the instance (#1612), by serving provider, model (`other` when not declared), operation, workflow (empty outside one) and outcome",
    ["provider", "model", "operation", "workflow", "outcome"],
  ),
  modelCallDuration: histogram(
    "agboss.instance.models.call.duration",
    "s",
    "How long a model call took on the instance, queue wait and retries included (#1612), by serving provider, model and operation",
    ["provider", "model", "operation"],
    MODEL_DURATION_BUCKETS,
  ),
  modelTtft: histogram(
    "agboss.instance.models.ttft",
    "s",
    "Time to the first content token of a streamed model call (#1612), by serving provider and model; never recorded for a call that is not streamed",
    ["provider", "model"],
    MODEL_TTFT_BUCKETS,
  ),
  modelTokens: counter(
    "agboss.instance.models.tokens",
    "{token}",
    "Tokens billed by model calls made on the instance (#1612), by serving provider, model, workflow and kind: input (uncached), output, cache_read, cache_write, reasoning",
    ["provider", "model", "workflow", "kind"],
  ),
  modelSpend: counter(
    "agboss.instance.models.spend",
    "USD",
    "USD billed by model calls made on the instance (#1612), under the serving provider and model — a fallback hop under its own — by workflow",
    ["provider", "model", "workflow"],
  ),
  modelQueueWaiting: labelledGauge(
    "agboss.instance.models.queue.waiting",
    "{call}",
    "Model calls waiting for room in a provider's rate-limit queue on the instance (#1612), by provider",
    ["provider"],
  ),
  modelQueueWait: histogram(
    "agboss.instance.models.queue.wait",
    "s",
    "How long a model call waited for room in its provider's rate-limit queue before it was let in (#1612), by provider",
    ["provider"],
    MODEL_QUEUE_WAIT_BUCKETS,
  ),
  modelRateLimitThrottles: counter(
    "agboss.instance.models.rate_limit.throttles",
    "{throttle}",
    "Provider answers of 429 that slowed the provider's queue down on the instance (#1612), by provider",
    ["provider"],
  ),
  modelCircuitState: labelledGauge(
    "agboss.cluster.models.circuit.state",
    "{state}",
    "A provider's circuit breaker state as read from the shared store (#1612): 1 for the current state, 0 for the other two, by provider and state (aggregate with max)",
    ["provider", "state"],
  ),
  modelCircuitTransitions: counter(
    "agboss.instance.models.circuit.transitions",
    "{transition}",
    "State changes of a provider's circuit breaker made by calls of the instance (#1612), by provider, from and to",
    ["provider", "from", "to"],
  ),
  modelFallbacks: counter(
    "agboss.instance.models.fallbacks",
    "{fallback}",
    "Model calls that moved down a provider's fallback chain on the instance (#1612), by provider and model it left and entered, and reason",
    ["from_provider", "to_provider", "from_model", "to_model", "reason"],
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
