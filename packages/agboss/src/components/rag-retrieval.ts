import type { ModelCascade } from "../models/model-cascade.js";
import { indexOf, retrieveOf, type RagRuntime } from "../rag/rag-source.js";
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
import type { WorkflowServices } from "../workflow.js";
import type { Class } from "./injection.js";
import type { RagMeta } from "./rag.js";
import { boundRerankerOf } from "./rag-reranker.js";
import { scopeKeyOfRetrieval } from "./rag-scope.js";

/** What reads the passages of a scope: the source's `retrieve`, or (a test's) a stand-in for it. */
export type RagFetch = (
  query: string,
  options: RagRetrieveOptions<unknown>,
) => Promise<RagRetrieval>;

/**
 * The core's retrieval of a knowledge base: the scope's, reranked when it says so. `fetch` replaces
 * only the read of the source (a test's inline documents); the scope and the reranker stay.
 */
export function knowledgeRetrieveOf(
  meta: RagMeta,
  source: object,
  reranker: BoundReranker | undefined,
  services: WorkflowServices,
  fetchOver?: RagFetch,
): RagRuntime["retrieve"] {
  const read: RagFetch = withEmbeddingSpend(
    fetchOver ?? ((query, options) => retrieveOf(source, query, options)),
  );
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
    const fetch = fetchOf(query, signal, key, filter);
    if (reranker === undefined) return fetch(topK);
    const { rerankedRetrieval } = await lazyLoad(import("../rag/rerank.js"));
    return rerankedRetrieval(fetch, reranker, {
      query,
      topK,
      ...key,
      signal,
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
): Promise<RagIndexReport | undefined> {
  const { value: report, records } = await collectingRagSpend(() => indexOf(source, options));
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
  return {
    name: meta.name,
    topK: meta.topK,
    retrieve: knowledgeRetrieveOf(meta, source, reranker, services, fetch),
  };
}
