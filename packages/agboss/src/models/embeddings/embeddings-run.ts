import { assertOutsideRunOnce } from "../../app/idempotency-scope.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { currentFrame } from "../../flow/context/frame.js";
import type { UsageRecord } from "../../finops/usage.js";
import { takenEmbeddingSpendOf } from "../../finops/embedding-spend.js";
import { SpendOutsideStepError } from "../../components/spend-recorder.js";
import {
  ragSpendCollector,
  type EmbedOptions,
  type EmbeddedBatch,
  type EmbeddingService,
  type EmbeddingTarget,
} from "../../components/embeddings.js";
import { usd } from "../../units/index.js";
import type { EmbedSpec } from "../../llm/gateway.js";

/**
 * One `Embeddings.embed` call (#1519): the texts split into requests of the provider's batch size, each
 * request's worst case checked against the execution's budgets before it is sent — the input's UTF-8 bytes
 * as its tokens, at the model's input price — and its spend charged when it is answered, so the next
 * request sees it. A cancel, or a budget a charge exhausted, stops before the next request.
 */

/** Who calls and what answers. */
export interface EmbeddingCaller {
  readonly consumer: string;
  readonly service: EmbeddingService | undefined;
}

/** A spend in dollars and tokens. */
interface Spent {
  readonly usd: number;
  readonly tokens: number;
}

/**
 * Where the spend goes: the `@Rag` pipeline's collector, else the step's (or tool call's) report. `pending` is what
 * was spent and is not in the budgets' tally yet: the collector's records (the pipeline charges them when the
 * retrieval or the index ends), nothing for a report (tallied the moment it is made).
 */
interface Sink {
  readonly report: (record: UsageRecord) => void;
  readonly pending: () => Spent;
  readonly signal: AbortSignal | undefined;
  readonly breachIf: ((extra: Spent) => Error | undefined) | undefined;
}

/** What `records` of embeddings spent together: their dollars and their input tokens (an embedding has no output). */
const spentOf = (records: readonly UsageRecord[]): Spent => ({
  usd: records.reduce((sum, record) => sum + record.costUsd, 0),
  tokens: records.reduce((sum, record) => sum + record.inputTokens, 0),
});

function sinkOf(consumer: string): Sink {
  const frame = currentFrame();
  const open = frame?.isClosed() === false ? frame : undefined;
  const breachIf = open?.services.breachIf;
  const signal = open?.execution.signal;
  const collector = ragSpendCollector();
  if (collector !== undefined)
    return {
      report: (record) => collector.push(record),
      // every request the pipeline made so far, this call's and the source's other calls': none is tallied yet
      pending: () => spentOf(collector),
      signal,
      breachIf,
    };
  const report = open?.services.reportUsage;
  if (report === undefined)
    throw new SpendOutsideStepError({
      message: `[spend.outside-step] ${consumer} embedded texts outside a step, a tool call or a @Rag's retrieve / index — embed while one runs, so its cost has an execution to be billed to`,
    });
  // a report is tallied the moment it is made: nothing is pending
  return { report, pending: () => ({ usd: 0, tokens: 0 }), signal, breachIf };
}

/** The texts and options as given: a list of texts and, when set, a whole number of dimensions from 1. */
function checkedInput(consumer: string, texts: unknown, options: EmbedOptions): readonly string[] {
  if (!Array.isArray(texts) || !texts.every((text) => typeof text === "string"))
    throw new ConfigError.Component({
      message: `${consumer}: Embeddings.embed takes a list of texts`,
    });
  const { dimensions } = options;
  if (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions <= 0))
    throw new ConfigError.Component({
      message: `[rag.invalid-dimensions] ${consumer}: dimensions is not a whole number from 1`,
    });
  return texts;
}

/** The requests of `texts`, `size` texts each, in order; no `size` (no `maxBatchSize`): one request of all. */
function batchesOf(
  texts: readonly string[],
  size: number | undefined,
): readonly (readonly string[])[] {
  if (size === undefined) return [texts];
  const batches: string[][] = [];
  for (let at = 0; at < texts.length; at += size) batches.push(texts.slice(at, at + size));
  return batches;
}

/** A request's worst case: one token per UTF-8 byte of its texts, at the model's input price. */
function worstCaseOf(
  texts: readonly string[],
  service: EmbeddingService,
  target: EmbeddingTarget,
): { readonly usd: number; readonly tokens: number } {
  const tokens = texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  const price = service.priceOf(target);
  return { usd: price === undefined ? 0 : (tokens * price.inputPerMillion) / 1_000_000, tokens };
}

/** One request as the gateway takes it: who asks, the provider and model, the texts and what was asked of them. */
function specOf(
  consumer: string,
  target: EmbeddingTarget,
  texts: readonly string[],
  options: Pick<EmbedOptions, "dimensions" | "taskType"> & {
    readonly signal?: AbortSignal | undefined;
  },
): EmbedSpec {
  return {
    caller: `embeddings:${consumer}`,
    ...target,
    texts,
    ...(options.dimensions === undefined ? {} : { dimensions: options.dimensions }),
    ...(options.taskType === undefined ? {} : { taskType: options.taskType }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
}

function plus(a: Spent, b: Spent): Spent {
  return { usd: a.usd + b.usd, tokens: a.tokens + b.tokens };
}

export async function runEmbeddings(
  caller: EmbeddingCaller,
  model: string,
  given: readonly string[],
  options: EmbedOptions,
): Promise<EmbeddedBatch> {
  const { consumer, service } = caller;
  // a store may run a `runOnce`'s `execute` again: an embedding paid in it would be paid twice
  assertOutsideRunOnce(`Embeddings.embed of ${consumer}`);
  const texts = checkedInput(consumer, given, options);
  if (texts.length === 0) return { vectors: [], tokens: 0, costUsd: usd(0), usage: [] };
  const sink = sinkOf(consumer);
  if (service === undefined)
    throw new TypeError(`${consumer}: this application has no model gateway for embeddings`);
  const target = service.target(model, options.modelProvider);
  const signal = options.signal ?? sink.signal;
  const vectors: Float32Array[] = [];
  const usage: UsageRecord[] = [];
  for (const batch of batchesOf(texts, service.batchSize(target))) {
    signal?.throwIfAborted();
    // the request's worst case on top of what was spent and is not tallied yet: never past a budget, batch after batch
    const breach = sink.breachIf?.(plus(sink.pending(), worstCaseOf(batch, service, target)));
    if (breach !== undefined) throw breach;
    const outcome = await service
      .call(specOf(consumer, target, batch, { ...options, signal }))
      .catch((error: unknown) => {
        // what the failed request had been billed before it failed is charged all the same (review 0.1.4 I-4)
        const billed = takenEmbeddingSpendOf(error);
        if (billed !== undefined) sink.report(billed);
        throw error;
      });
    sink.report(outcome.usage);
    usage.push(outcome.usage);
    vectors.push(...outcome.vectors);
  }
  const spent = spentOf(usage);
  return { vectors, tokens: spent.tokens, costUsd: usd(spent.usd), usage };
}
