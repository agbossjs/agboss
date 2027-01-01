import { RunnableLambda, type RunnableConfig } from "../../langchain-adapter/runnables.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { RagSearchReport } from "../../flow/runtime/rag-calls.js";
import { CITE_INSTRUCTION, knowledgeBlock } from "../../prompts/rag.js";
import { RAG_INDEX_EMPTY_CODE, RERANK_FAILED_CODE, type KnowledgeSource } from "../../rag/types.js";
import { searchFieldOf } from "../../rag/search-identity.js";
import { retrievalRecordsOf } from "../../rag/retrieval-spend.js";
import type { ExecutionObserverManager } from "../../core/observer-manager.js";
import { reportNodeEvent } from "../../flow/observers/execution-event.js";
import { DEFAULT_MAX_RESULT_SIZE } from "../../tools/index.js";
import type { Bytes } from "../../units/index.js";
import { lazyLoad } from "../../infrastructure/clock.js";

/** A knowledge base's block within the agent's `maxResultSize` (#336), the marker after a cut. */
async function boundedBlock(block: string, maxResultSize: Bytes): Promise<string> {
  const { boundedText } = await lazyLoad(import("../agent-loop/tool-result-size.js"));
  const { kept, marker } = boundedText(block, maxResultSize);
  return `${kept}${marker}`;
}

const KNOWLEDGE_FAILURES: ReadonlySet<unknown> = new Set([
  RERANK_FAILED_CODE,
  RAG_INDEX_EMPTY_CODE,
]);

/**
 * A search that must fail the step, whoever asked for it: a reranking that failed under `RerankFailurePolicy.FailStep`,
 * an index with no documents under `EmptyIndexPolicy.FailStep` (by its code: its class loads lazily).
 */
export const isKnowledgeFailure = (error: unknown): boolean =>
  error instanceof Error && KNOWLEDGE_FAILURES.has(Reflect.get(error, "code"));

/**
 * Before the agent's loop, each knowledge base is asked for the task's top-k search results. Each
 * retrieval is a named runnable (`rag:<name>`), so it is a span in the trace; its cost and tokens
 * are billed to `rag:<name>`, a reranker's to `reranker:<name>` (both the rag category). A failure
 * fails the step — a broken endpoint, credentials, a source that cannot name its scope, a reranker
 * that failed under `RerankFailurePolicy.FailStep` (the default), an index that holds no documents
 * under `EmptyIndexPolicy.FailStep` (the default), a block rule of a PII policy on
 * what the reranker's model would read — never a silent turn without the knowledge the agent was
 * given. A knowledge base that is allowed to degrade says so: its `RagReranker` has
 * `onFailure: RerankFailurePolicy.Fallback`, its `@Rag` has `onEmptyIndex: EmptyIndexPolicy.Continue`.
 */
export async function gatherKnowledge(
  sources: readonly KnowledgeSource[],
  query: string,
  config: RunnableConfig | undefined,
  observer?: ExecutionObserverManager,
  maxResultSize: Bytes = DEFAULT_MAX_RESULT_SIZE,
): Promise<{
  readonly block: string;
  readonly records: UsageRecord[];
  readonly searches: readonly RagSearchReport[];
}> {
  const records: UsageRecord[] = [];
  const searches: RagSearchReport[] = [];
  const blocks: string[] = [];
  const signal = config?.signal ?? new AbortController().signal;
  for (const source of sources) {
    const { name } = source;
    await reportNodeEvent((base) => observer?.onRagStart({ ...base, name, input: query }));
    const retrieval = await RunnableLambda.from((q: string) =>
      source.retrieve(q, { topK: source.topK, signal }),
    ).invoke(query, { ...config, runName: `rag:${source.name}` });
    await reportNodeEvent((base) => observer?.onRagEnd({ ...base, name, output: retrieval }));
    records.push(...retrievalRecordsOf(source.name, retrieval));
    searches.push({
      rag: source.name,
      query,
      results: retrieval.results,
      ...source.retrieval,
      ...searchFieldOf(retrieval),
    });
    if (retrieval.results.length > 0)
      blocks.push(
        await boundedBlock(knowledgeBlock(source.name, retrieval.results), maxResultSize),
      );
  }
  return {
    block: blocks.length === 0 ? "" : `${blocks.join("\n\n")}\n\n${CITE_INSTRUCTION}\n\n`,
    records,
    searches,
  };
}
