import type { ModelCascade } from "../models/model-cascade.js";
import { indexOf, retrieveArmsOf, retrieveOf, type RagRuntime } from "../rag/rag-source.js";
import { capabilitiesOf, hasRetrieveArms } from "../rag/capabilities.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { usd } from "../units/index.js";
import type {
  KnowledgeRetrieval,
  RagRetrieval,
  RagIndexOptions,
  RagIndexReport,
  RagRetrieveOptions,
  RagScopeKey,
} from "../rag/types.js";
import type { BoundReranker } from "../rag/rerank.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { UsageRecord } from "../finops/usage.js";
import { collectingRagSpend } from "./embeddings.js";
import { retrievalTraceOf, retrievalWiringOf, type RetrievalWiring } from "./rag-wiring.js";
import type { WorkflowServices } from "../workflow.js";
import type { Class } from "./injection.js";
import type { RagMeta } from "./rag.js";
import { meteredRetrieval } from "../rag/metered-retrieval.js";
import { boundRerankerOf } from "./rag-reranker.js";
import { inSearch, searchIdentityOf, type RagSearchIdentity } from "../rag/search-identity.js";
import { replayedAnswer } from "../app/dry-run-scope.js";
import { scopeKeyOfRetrieval, tenantOfRetrieval } from "./rag-scope.js";

/** What reads the passages of a scope: the source's `retrieve`, or (a test's) a stand-in for it. */
export type RagFetch = (
  query: string,
  options: RagRetrieveOptions<unknown>,
) => Promise<RagRetrieval>;

/** A read of the source under its declared policy (#1551); the plain read for a `@Rag` that declares none. */
function policyRead(
  source: object,
  plain: RagFetch,
  fetchOver: RagFetch | undefined,
  wiring: RetrievalWiring | undefined,
): RagFetch {
  if (wiring === undefined) return plain;
  const arms =
    fetchOver === undefined && hasRetrieveArms(source.constructor)
      ? (query: string, options: RagRetrieveOptions<unknown>) =>
          retrieveArmsOf(source, query, options)
      : undefined;
  return async (query, options) => {
    const { retrievalByPolicy } = await lazyLoad(import("../rag/hybrid-read.js"));
    return retrievalByPolicy(
      wiring.policy,
      wiring.capabilities,
      { embeddings: wiring.embeddings, modelProvider: wiring.modelProvider },
      { read: plain, arms },
      query,
      options,
    );
  };
}

/**
 * What a kept execution's very same search found, in a fork's dry run that replays it (#1621): asked once the search has
 * its scope, wherever it is made; free, for nothing is searched or reranked.
 */
async function keptRetrieval(
  name: string,
  query: string,
  identity: RagSearchIdentity,
): Promise<KnowledgeRetrieval | undefined> {
  const kept = await replayedAnswer({ boundary: "rag", name, input: query, options: identity });
  return kept?.value as KnowledgeRetrieval | undefined;
}

/**
 * The core's retrieval of a knowledge base: the scope's, reranked when it says so. `fetch` replaces
 * only the read of the source (a test's inline documents); the scope and the reranker stay. A `@Rag` that declares
 * a retrieval (#1551) is read under it: the query embedded once and the arms fused, inside the same spend collector.
 */
export function knowledgeRetrieveOf(
  meta: RagMeta,
  source: object,
  reranker: BoundReranker | undefined,
  services: WorkflowServices,
  fetchOver?: RagFetch,
  wiring?: RetrievalWiring,
): RagRuntime["retrieve"] {
  const plain: RagFetch = fetchOver ?? ((query, options) => retrieveOf(source, query, options));
  const counted = withEmbeddingSpend(policyRead(source, plain, fetchOver, wiring));
  const mode = wiring?.policy.mode ?? "lexical";
  // every read of the source is a counted retrieval (#1612)
  const read: RagFetch = (query, options) =>
    meteredRetrieval({ rag: meta.name, mode }, () => counted(query, options));
  const filtered =
    wiring?.capabilities.metadataFilter ?? capabilitiesOf(source.constructor).metadataFilter;
  const fetchOf =
    (query: string, signal: AbortSignal, key: RagScopeKey, filter: unknown) => (topK: number) =>
      read(query, {
        topK,
        signal,
        ...key,
        ...(filter === undefined ? {} : { filter }),
      });
  return async (query, { topK, signal, filter }): Promise<KnowledgeRetrieval> => {
    // the scope first: a call that cannot name its scope reads nothing, and a reranker is never reached
    const key = scopeKeyOfRetrieval(meta, source, services);
    // a filter its backend cannot apply would widen the search: refused, never dropped
    if (filter !== undefined && !filtered)
      throw new ConfigError.Component({
        message: `[rag.unsupported-capability] ${meta.name}: a filter on ${source.constructor.name}, whose capabilities have no metadataFilter`,
      });
    const fetch = fetchOf(query, signal, key, filter);
    const digests = { services, tenantId: tenantOfRetrieval(), rag: meta.name };
    const identity = searchIdentityOf(key, { topK, filter }, digests);
    return inSearch(identity, async () => {
      const kept = await keptRetrieval(meta.name, query, identity);
      if (kept !== undefined) return kept;
      if (reranker === undefined) return fetch(topK);
      const { rerankedRetrieval } = await lazyLoad(import("../rag/rerank.js"));
      return rerankedRetrieval(fetch, reranker, { query, topK, ...key, signal });
    });
  };
}

/**
 * A read whose `Embeddings` spend joins its retrieval's (#1519): the pipeline charges what the source's
 * embeddings spent, once — a record the source also returned in its own `usage` is not counted twice.
 */
export const withEmbeddingSpend =
  (read: RagFetch): RagFetch =>
  async (query, options) => {
    const { value, records } = await collectingRagSpend(() => read(query, options));
    if (records.length === 0) return value;
    const own: readonly UsageRecord[] = (value as KnowledgeRetrieval).usage ?? [];
    const seen = new Set(own);
    const usage = [...own, ...records.filter((record) => !seen.has(record))];
    return { ...value, usage } as KnowledgeRetrieval;
  };

/**
 * A source's index build with what its `Embeddings` spent added to its report (#1519): the report's tokens
 * and cost are the source's own plus its embeddings', counted once.
 */
export async function indexWithEmbeddingSpend(
  source: object,
  options: RagIndexOptions,
  wiring?: RetrievalWiring,
): Promise<RagIndexReport | undefined> {
  const given = indexOptionsOf(options, wiring);
  const { value: report, records } = await collectingRagSpend(() => indexOf(source, given));
  if (records.length === 0) return report;
  // a source with no index (no report) embedded nothing in it: records come with a report
  return (
    report && {
      ...report,
      tokens: records.reduce((sum, record) => sum + record.inputTokens, report.tokens ?? 0),
      costUsd: usd(records.reduce((sum, record) => sum + record.costUsd, report.costUsd ?? 0)),
    }
  );
}

/**
 * An index build's options under the `@Rag`'s policy (#1551): the policy, and for a dense arm `embedDocuments` —
 * the arm's model, its `dimensions`, the build's signal — whose spend the pipeline collects and charges once.
 */
function indexOptionsOf(
  options: RagIndexOptions,
  wiring: RetrievalWiring | undefined,
): RagIndexOptions {
  if (wiring === undefined) return options;
  const { policy } = wiring;
  if (policy.mode === "lexical") return { ...options, retrieval: policy };
  const { embeddingModel, dimensions } = policy.dense;
  const embedDocuments = (texts: readonly string[]) =>
    wiring.embeddings().embedDocuments(embeddingModel, texts, {
      signal: options.signal,
      ...(dimensions === undefined ? {} : { dimensions }),
      ...(wiring.modelProvider === undefined ? {} : { modelProvider: wiring.modelProvider }),
    });
  return { ...options, retrieval: policy, embedDocuments };
}

/**
 * The index build of a `@Rag` as the CLI's `rag index` runs it (#1519, #1551): its source's `index`, a dense arm's
 * documents embedded through the pipeline's `embedDocuments`, everything spent added to the report once.
 */
export function knowledgeIndexOf(
  meta: RagMeta,
  source: object,
  instance: (cls: Class) => unknown,
  services: WorkflowServices,
): (options: RagIndexOptions) => Promise<RagIndexReport | undefined> {
  const wiring = retrievalWiringOf(meta, source, instance, services);
  return (options) => indexWithEmbeddingSpend(source, options, wiring);
}

/** What the container binds to a `@Rag` instance it creates: its name, `topK` and retrieval pipeline. */
export function buildRagRuntime(
  meta: RagMeta,
  source: object,
  instance: (cls: Class) => unknown,
  services: WorkflowServices,
  cascade: ModelCascade,
  fetch?: RagFetch,
): RagRuntime {
  const reranker = boundRerankerOf(meta, instance, services, cascade);
  const wiring = retrievalWiringOf(meta, source, instance, services);
  return {
    name: meta.name,
    topK: meta.topK,
    retrieve: knowledgeRetrieveOf(meta, source, reranker, services, fetch, wiring),
    ...(wiring === undefined ? {} : { retrieval: retrievalTraceOf(wiring.policy) }),
  };
}
