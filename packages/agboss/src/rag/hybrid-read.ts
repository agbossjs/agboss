import type { Embeddings } from "../components/embeddings.js";
import type { Class } from "../components/injection.js";
import { usd } from "../units/index.js";
import { fusesNatively, type RagCapabilities } from "./capabilities.js";
import { fuseRetrievals } from "./fusion.js";
import type { ResolvedRagRetrievalPolicy } from "./retrieval-policy.js";
import type {
  KnowledgeRetrieval,
  RagArmRetrievals,
  RagRetrieval,
  RagRetrieveOptions,
} from "./types.js";

/**
 * A dense or hybrid retrieval as the core runs it (#1551, loaded on its first use): the query embedded once with
 * the `@Rag`'s embedding model — inside the pipeline's spend collector, so the call is budget-checked before it is
 * sent and charged once, with the retrieval —, then the source's own fusion (`capabilities.nativeFusion`) or its two
 * arms (`retrieveArms`) fused by `fuseRetrievals`. Every read carries the call's scope key as given: the arms are
 * this scope's, and the fusion runs over this call's arms only.
 */

/** What reads a source: its `retrieve` (or a test's stand-in), and its `retrieveArms` when it has them. */
export interface PolicyReaders {
  readonly read: (query: string, options: RagRetrieveOptions<unknown>) => Promise<RagRetrieval>;
  readonly arms?:
    | ((query: string, options: RagRetrieveOptions<unknown>) => Promise<RagArmRetrievals>)
    | undefined;
}

/** How the query is embedded: the `Embeddings` of the pipeline and the provider the `@Rag` names. */
export interface QueryEmbedding {
  readonly embeddings: () => Embeddings;
  readonly modelProvider?: Class | undefined;
}

/** The query's vector from the dense arm's model, asked with its `dimensions`, under the call's signal. */
async function queryVectorOf(
  policy: Exclude<ResolvedRagRetrievalPolicy, { mode: "lexical" }>,
  embedding: QueryEmbedding,
  query: string,
  signal: AbortSignal,
): Promise<Float32Array> {
  const { embeddingModel, dimensions } = policy.dense;
  const { vector } = await embedding.embeddings().embedQuery(embeddingModel, query, {
    signal,
    ...(dimensions === undefined ? {} : { dimensions }),
    ...(embedding.modelProvider === undefined ? {} : { modelProvider: embedding.modelProvider }),
  });
  return vector;
}

/** Two optional amounts added: absent when both are. */
const sumOf = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);

/** The spend of both arms together: dollars, tokens and every record each handed on. */
function spendOfArms({ lexical, dense }: RagArmRetrievals): Omit<KnowledgeRetrieval, "results"> {
  const arms: readonly KnowledgeRetrieval[] = [lexical, dense];
  const usage = arms.flatMap((arm) => arm.usage ?? []);
  const costUsd = sumOf(lexical.costUsd, dense.costUsd);
  const tokens = sumOf(lexical.tokens, dense.tokens);
  return {
    ...(costUsd === undefined ? {} : { costUsd: usd(costUsd) }),
    ...(tokens === undefined ? {} : { tokens }),
    ...(usage.length === 0 ? {} : { usage }),
  };
}

/**
 * A retrieval under a declared policy: lexical as is (the policy passed on), dense with the query's vector, hybrid
 * fused by the source or by the core.
 */
export async function retrievalByPolicy(
  policy: ResolvedRagRetrievalPolicy,
  capabilities: RagCapabilities,
  embedding: QueryEmbedding,
  readers: PolicyReaders,
  query: string,
  options: RagRetrieveOptions<unknown>,
): Promise<RagRetrieval> {
  if (policy.mode === "lexical") return readers.read(query, { ...options, retrieval: policy });
  const queryVector = await queryVectorOf(policy, embedding, query, options.signal);
  options.signal.throwIfAborted();
  const given = { ...options, retrieval: policy, queryVector };
  if (
    policy.mode === "dense" ||
    fusesNatively(capabilities, policy.fusion.strategy) ||
    readers.arms === undefined
  )
    return readers.read(query, given);
  const topK = Math.max(policy.candidatesPerArm, options.topK);
  const arms = await readers.arms(query, { ...given, topK });
  const results = fuseRetrievals(
    { lexical: arms.lexical.results, dense: arms.dense.results },
    policy.fusion,
    options.topK,
  );
  return { results, ...spendOfArms(arms) };
}
