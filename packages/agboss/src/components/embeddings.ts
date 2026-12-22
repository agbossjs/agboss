import { AsyncLocalStorage } from "node:async_hooks";
import { lazyLoad } from "../infrastructure/clock.js";
import { currentFrame } from "../flow/context/frame.js";
import type { UsageRecord } from "../finops/usage.js";
import type { EmbedSpec, EmbeddingOutcome, ModelGateway } from "../llm/gateway.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { ModelKind } from "../models/model-kind.js";
import type { ModelPricing, PricedUse } from "../models/model-pricing.js";
import { modelProviderOf, type ModelProviderType } from "../models/model-provider.decorator.js";
import { directoryOf } from "../models/workflow-models.js";
import type { ModelPrice } from "../models/cost.js";
import type { EmbeddingTask } from "../models/handler.js";
import type { Usd } from "../units/index.js";
import type { Class } from "./injection.js";
import type { PiiPolicySet } from "../pii/policy-set.js";

/**
 * The injectable `Embeddings` (#1519): `deps: [Embeddings]` in a `@Rag`, a `@Tool`, an `@Action` or a service
 * of theirs, then `await this.embeddings.embed(model, texts)` — vectors from the application's
 * `ModelKind.Embeddings` provider, split into requests of its driver's `maxBatchSize`, every request checked
 * against the execution's budgets before it is sent (its worst case: one token per UTF-8 byte) and charged
 * the moment it is answered. Stateless: it reads another system and changes nothing (`effect: "reads"`), so a
 * read-only `@Rag.retrieve`, a `@Tool({ effect: "read-only" })` and a `@Channel`'s `poll` may use it.
 *
 * Who is charged: inside a `@Rag`'s `retrieve` or `index` the knowledge base's pipeline is — it adds what
 * the source's embeddings spent to the retrieval's (or the index report's) spend, once, so a source never
 * reports them itself; anywhere else the step or tool call it runs in is, at once. Outside both it fails
 * closed (`[spend.outside-step]`): a paid call always has an execution to be billed to.
 */

/** What one call of `embed` takes besides the model and the texts. */
export interface EmbedOptions {
  /** The length of each vector, asked of the model and checked in its answer; default the model's own. */
  readonly dimensions?: number;
  /** A search query or a document of the index: a model may embed them apart (Gemini's task types). */
  readonly taskType?: EmbeddingTask;
  /** Default the execution's signal: a cancel or an exhausted budget stops the next request. */
  readonly signal?: AbortSignal;
  /** The `@ModelProvider` that serves `model`; default the one embeddings provider of the application that does. */
  readonly modelProvider?: Class;
}

/**
 * The vectors of `texts`, one per text in order, and what the call spent: its input tokens, its cost and its
 * records (one per request). Inside a `@Rag` the pipeline charges them; a source never adds them to its own
 * `RagRetrieval` / `RagIndexReport`.
 */
export interface EmbeddedBatch {
  /** One vector per text, in the order of the texts. */
  readonly vectors: readonly Float32Array[];
  /** The input tokens of every request together. */
  readonly tokens: number;
  /** What every request cost together (0 for an unpriced provider). */
  readonly costUsd: Usd;
  /** One record per request, as it was charged. */
  readonly usage: readonly UsageRecord[];
}

/** One text's vector and what it spent. */
export interface EmbeddedQuery {
  /** The text's vector. */
  readonly vector: Float32Array;
  /** Its input tokens. */
  readonly tokens: number;
  /** What it cost (0 for an unpriced provider). */
  readonly costUsd: Usd;
  /** The request's record, as it was charged. */
  readonly usage: readonly UsageRecord[];
}

/** Texts in, vectors out: `deps: [Embeddings]`. */
export abstract class Embeddings {
  /** The vectors of `texts` from `model`, one per text in order: requests of the provider's batch size, each charged. */
  abstract embed(
    model: string,
    texts: readonly string[],
    options?: EmbedOptions,
  ): Promise<EmbeddedBatch>;

  /** One search query's vector (`taskType: "query"`). */
  async embedQuery(
    model: string,
    text: string,
    options: Omit<EmbedOptions, "taskType"> = {},
  ): Promise<EmbeddedQuery> {
    const { vectors, ...spent } = await this.embed(model, [text], {
      ...options,
      taskType: "query",
    });
    const [vector] = vectors;
    if (vector === undefined) throw new TypeError(`Embeddings: no vector for the query`);
    return { vector, ...spent };
  }

  /** The vectors of documents of the index (`taskType: "document"`), in requests of the driver's batch size. */
  embedDocuments(
    model: string,
    texts: readonly string[],
    options: Omit<EmbedOptions, "taskType"> = {},
  ): Promise<EmbeddedBatch> {
    return this.embed(model, texts, { ...options, taskType: "document" });
  }
}

/** Which provider serves an embedding model, by its `name`, with the model as its provider calls it. */
export interface EmbeddingTarget {
  readonly model: string;
  readonly modelProvider: string;
}

/** What answers `Embeddings` in an application: the provider of a model, its batch size and price, one request. */
export interface EmbeddingService {
  /** The provider of `model` (`[model.unserved-embedding-model]` when none, or several, serve it). */
  readonly target: (model: string, modelProvider?: Class) => EmbeddingTarget;
  /** The driver's `maxBatchSize`; none: the texts go in one request and the provider says what it refuses. */
  readonly batchSize: (target: EmbeddingTarget) => number | undefined;
  /** Its price per million input tokens; none for an unpriced provider (0 USD, tokens counted). */
  readonly priceOf: (target: EmbeddingTarget) => ModelPrice | undefined;
  readonly call: (spec: EmbedSpec) => Promise<EmbeddingOutcome>;
  /**
   * The application's own PII policies (#1713): what texts embedded outside any execution read
   * through (a `@Rag` indexed or searched from `onInit`, a schedule, `agboss rag index`); none known yet: none.
   */
  readonly outsidePolicies?: () => PiiPolicySet | undefined;
  /**
   * Whether the application declares PII policies of its own (#1713): an embedding with no reading
   * whose `outsidePolicies` cannot be resolved then refuses instead of sending its texts unmasked.
   */
  readonly declaresPolicies?: boolean;
}

/**
 * The application's `EmbeddingService` (#1519): a model's provider through its directory (`ModelKind.Embeddings`,
 * the one named or the one that serves it), the gateway's batch size and request, the provider's price.
 */
export function embeddingServiceOf(
  providers: readonly ModelProviderType[],
  gateway: ModelGateway,
  pricing: ModelPricing,
  outside?: OutsidePolicies,
): EmbeddingService | undefined {
  const { embed, embeddingBatchSize } = gateway;
  if (embed === undefined) return undefined;
  const directory = directoryOf(providers);
  const service: EmbeddingService = {
    target: (model, modelProvider) => {
      const named = modelProvider === undefined ? undefined : modelProviderOf(modelProvider).name;
      const query = {
        key: "Embeddings.embed",
        model,
        purpose: ModelKind.Embeddings,
        modelProvider: named,
      };
      const resolution = directory.resolve(query);
      if (resolution.kind === "problem")
        throw new ConfigError.ModelSettings({ problems: [resolution.problem] });
      return { model, modelProvider: resolution.provider.options.name };
    },
    batchSize: ({ model, modelProvider }) => embeddingBatchSize?.(modelProvider, model),
    priceOf: ({ model, modelProvider }) => {
      const use: PricedUse = { model, modelProvider };
      return pricing(use).price;
    },
    call: embed,
    ...(outside === undefined
      ? {}
      : { outsidePolicies: outside.policies, declaresPolicies: outside.isDeclared }),
  };
  const know = outside?.know;
  // Stryker disable next-line ConditionalExpression: a service kept with nothing to tell is one never told
  if (know !== undefined) knowers.set(service, know);
  return service;
}

/** How each embedding service built with a holder of the application's policies is told them (#1713). */
const knowers = new WeakMap<EmbeddingService, (policies: PiiPolicySet | undefined) => void>();

/**
 * A holder of the application's own policies, filled once its PII runtime is built — which the services come
 * before (#1713): `servicesFor` makes it, `piiFor` fills it (`knowOutsidePolicies`).
 */
export function heldOutsidePolicies(
  pii: { readonly application?: readonly unknown[] } | undefined,
): OutsidePolicies {
  const known: { policies?: PiiPolicySet | undefined } = {};
  return {
    policies: () => known.policies,
    isDeclared: (pii?.application?.length ?? 0) > 0,
    know: (policies) => {
      known.policies = policies;
    },
  };
}

/** Tells an embedding service the application's policies (#1713); nothing for one with no holder. */
export function knowOutsidePolicies(
  service: EmbeddingService | undefined,
  policies: PiiPolicySet | undefined,
): void {
  // Stryker disable next-line ConditionalExpression: no service is kept under no service
  if (service !== undefined) knowers.get(service)?.(policies);
}

/** The application's own PII policies, as an embedding with no reading takes them (#1713). */
export interface OutsidePolicies {
  /** The set, once it is known (`undefined` before). */
  readonly policies: () => PiiPolicySet | undefined;
  /** Whether the application lists any: one that does never embeds unmasked. */
  readonly isDeclared: boolean;
  /** Fills the holder (`heldOutsidePolicies`); absent: the set is known from the start. */
  readonly know?: (policies: PiiPolicySet | undefined) => void;
}

/** The `embed` of a workflow's services (#1519): the application's `EmbeddingService`, when its gateway embeds. */
export function embeddingServicesOf(
  providers: readonly ModelProviderType[],
  gateway: ModelGateway,
  pricing: ModelPricing,
  outside?: OutsidePolicies,
): { readonly embed?: EmbeddingService } {
  const embed = embeddingServiceOf(providers, gateway, pricing, outside);
  return embed === undefined ? {} : { embed };
}

/** Where a `@Rag`'s embeddings spend goes while its pipeline runs `retrieve` or `index`. */
const ragSpend = new AsyncLocalStorage<UsageRecord[]>();

/**
 * `work` run as a knowledge base's `retrieve` or `index` (internal): every `Embeddings` call in it is collected,
 * not reported — the pipeline adds `records` to the retrieval's spend, once. When `work` fails, what it
 * already spent is reported to the step it runs in before the failure goes on: a paid request is never lost.
 */
export async function collectingRagSpend<T>(
  work: () => Promise<T>,
): Promise<{ readonly value: T; readonly records: readonly UsageRecord[] }> {
  const records: UsageRecord[] = [];
  try {
    const value = await ragSpend.run(records, work);
    return { value, records };
  } catch (error) {
    const frame = currentFrame();
    const report = frame?.isClosed() === false ? frame.services.reportUsage : undefined;
    for (const record of records) report?.(record);
    throw error;
  }
}

/** The collector of the `@Rag` pipeline the call runs in; none outside one (internal). */
export const ragSpendCollector = (): UsageRecord[] | undefined => ragSpend.getStore();

/** The injected `Embeddings`: one per consumer, its calls run (and loaded) on the first one. */
export class LiveEmbeddings extends Embeddings {
  constructor(
    private readonly consumer: string,
    private readonly service: EmbeddingService | undefined,
  ) {
    super();
    Object.freeze(this);
  }

  async embed(
    model: string,
    texts: readonly string[],
    options: EmbedOptions = {},
  ): Promise<EmbeddedBatch> {
    const { runEmbeddings } = await lazyLoad(import("../models/embeddings/embeddings-run.js"));
    return runEmbeddings({ consumer: this.consumer, service: this.service }, model, texts, options);
  }
}
