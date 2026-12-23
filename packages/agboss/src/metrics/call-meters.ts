import type { UsageRecord } from "../finops/usage.js";
import type { Clock } from "../infrastructure/clock.js";
import type { ModelOperation, ModelOutcome } from "./model-metric-specs.js";
import type { RagMode } from "./rag-metric-specs.js";

/**
 * What the model, RAG and channel code of an instance reports to its metrics (#1612): types only —
 * the code that reports imports this, the meters themselves load with `meterProvider`. Every report
 * is plain, bounded data (names, enums, seconds); a meter never reads an id, a tenant or a message.
 */

/** A model call that ended (a chat call, a streamed one, a decision, an embeddings batch). */
export interface ModelCallReport {
  readonly provider: string;
  readonly model: string;
  readonly operation: ModelOperation;
  readonly outcome: ModelOutcome;
  /** The call's whole latency on the monotonic clock. */
  readonly seconds: number;
  /** A streamed call's time to its first content token; absent when none came or it was not streamed. */
  readonly ttftSeconds?: number | undefined;
}

/** A call that moved down a provider's fallback chain. */
export interface ModelFallbackReport {
  readonly fromProvider: string;
  readonly toProvider: string;
  readonly fromModel: string;
  readonly toModel: string;
  readonly reason: string;
}

export interface ModelMeters {
  /** A call ended. The workflow is read from the current step; none outside one. */
  call(report: ModelCallReport): void;
  /** A usage record was made: its billed tokens and USD, under its serving provider and model. */
  usage(record: UsageRecord): void;
  /** A call waited `seconds` in a provider's queue before it was let in. */
  queueWait(provider: string, seconds: number): void;
  /** A provider answered 429 and its queue slowed down. */
  throttled(provider: string): void;
  transition(provider: string, from: string, to: string): void;
  fallback(report: ModelFallbackReport): void;
}

/** A retrieval of a `@Rag` that ended. */
export interface RetrievalReport {
  readonly rag: string;
  readonly mode: RagMode;
  readonly results: number;
  readonly failed: boolean;
  readonly seconds: number;
}

/** A reranker run that ended. */
export interface RerankReport {
  readonly rag: string;
  readonly reranker: string;
  readonly outcome: "reranked" | "fell-back" | "failed";
  readonly seconds: number;
}

export interface RagMeters {
  retrieval(report: RetrievalReport): void;
  rerank(report: RerankReport): void;
}

/** The instance's meters, as the code that reports finds them (`ProviderCalls.meters`, `ExecutionObserverManager.meters`). */
export interface CallMeters {
  readonly models: ModelMeters;
  readonly rag: RagMeters;
  /** The instance's clock: durations are measured on its `monotonicNow()`. */
  readonly clock: Clock;
}
