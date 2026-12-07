import type { ModelCascade } from "../models/model-cascade.js";
import { retrieveOf, type RagRuntime } from "../rag/rag-source.js";
import type {
  KnowledgeRetrieval,
  RagRetrieval,
  RagRetrieveOptions,
  RagScopeKey,
} from "../rag/types.js";
import type { BoundReranker } from "../rag/rerank.js";
import { lazyLoad } from "../infrastructure/clock.js";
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
  const read: RagFetch = fetchOver ?? ((query, options) => retrieveOf(source, query, options));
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
