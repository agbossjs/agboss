import { counter, histogram, type MetricSpec } from "./metric-spec.js";

/** The `@Rag` retrieval and `@RagReranker` metrics (#1612); part of `METRICS`. */

/** The bounds, in seconds, of a retrieval or a reranking: 5 ms to 15 s. */
export const RAG_DURATION_BUCKETS: readonly number[] = [
  0.005, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15,
];
/** The bounds of how many passages a retrieval returned; 0 is its own bucket. */
export const RAG_RESULTS_BUCKETS: readonly number[] = [0, 1, 3, 5, 10, 20, 50];

/** How a `@Rag` retrieves. */
export const RAG_MODES = ["lexical", "dense", "hybrid"] as const;
export type RagMode = (typeof RAG_MODES)[number];

export const RAG_METRICS = {
  ragRetrievals: counter(
    "agboss.instance.rag.retrievals",
    "{retrieval}",
    "Retrievals of a `@Rag` made on the instance (#1612), by rag, workflow (empty outside one), mode and outcome (succeeded, empty — no passage —, failed)",
    ["rag", "workflow", "mode", "outcome"],
  ),
  ragRetrievalDuration: histogram(
    "agboss.instance.rag.retrieval.duration",
    "s",
    "How long a retrieval of a `@Rag` took on the instance (#1612), by rag and mode",
    ["rag", "mode"],
    RAG_DURATION_BUCKETS,
  ),
  ragRetrievalResults: histogram(
    "agboss.instance.rag.retrieval.results",
    "{document}",
    "How many passages a retrieval returned (#1612), by rag and mode: a rise of the zero bucket is an empty index or a broken query",
    ["rag", "mode"],
    RAG_RESULTS_BUCKETS,
  ),
  ragReranks: counter(
    "agboss.instance.rag.reranks",
    "{rerank}",
    "Reranker runs of a `@Rag` on the instance (#1612), by rag, reranker, workflow and outcome (reranked, fell-back, failed)",
    ["rag", "reranker", "workflow", "outcome"],
  ),
  ragRerankDuration: histogram(
    "agboss.instance.rag.rerank.duration",
    "s",
    "How long a reranker run took on the instance (#1612), by rag and reranker",
    ["rag", "reranker"],
    RAG_DURATION_BUCKETS,
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
