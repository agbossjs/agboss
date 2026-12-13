import { rerankedRetrieval } from "../../rag/rerank.js";
import { retrieveArmsOf } from "../../rag/rag-source.js";
import { RagScope, RerankFailurePolicy, type RagRetrieval } from "../../rag/types.js";
import {
  capabilitiesOf,
  fusesNatively,
  hasRetrieveArms,
  type RagCapabilities,
} from "../../rag/capabilities.js";
import { retrievalByPolicy } from "../../rag/hybrid-read.js";
import {
  DEFAULT_LEXICAL_LANGUAGE,
  DEFAULT_RRF_K,
  type RagSimilarity,
  type ResolvedRagRetrievalPolicy,
} from "../../rag/retrieval-policy.js";
import type { RagIndexOptions } from "../../rag/types.js";
import { MockEmbeddings } from "../mock-embeddings.js";
import {
  conceptVector,
  CONTRACT_DIMENSIONS,
  CONTRACT_EMBEDDING_MODEL,
  WIDE,
  type ContractRetrievalAsk,
  type ContractRetrieve,
  type ContractReranker,
  type ContractSource,
  type ObservedRagCall,
  type RagCaseContext,
  type RagSourceContractTarget,
} from "./rag-source-data.js";

/**
 * How the RAG source contract asks a source by a policy (#1551): what its capabilities serve, the resolved policy of
 * a case's ask on the suite's concept vectors, the core's own dense and hybrid read (`retrievalByPolicy`) through the
 * target's reranker, and the scope a call carries.
 */

/** The hybrid parts of a case's context, and what an index build is given besides its scope. */
export type HybridContext = Pick<
  RagCaseContext,
  "reranked" | "capabilities" | "declared" | "serves" | "retrieveBy" | "policyOf" | "embedded"
> & { readonly indexOptions: Partial<Pick<RagIndexOptions, "retrieval" | "embedDocuments">> };

/** The hybrid parts of a case's context over `own`: its capabilities, its policy reads, the suite's vectors. */
export function hybridContextOf<TSource extends object>(
  target: RagSourceContractTarget<TSource>,
  own: object,
  source: ContractSource,
  scope: RagScope,
  calls: ObservedRagCall[],
): HybridContext {
  const capabilities = capabilitiesOf(own.constructor);
  const arms = hasRetrieveArms(own.constructor);
  // what a source does not declare is not proven: its dense and hybrid cases need its capabilities said
  const declared = Reflect.get(own.constructor, "capabilities") !== undefined;
  const embeddings = new MockEmbeddings(new Map([[CONTRACT_EMBEDDING_MODEL, conceptVector]]));
  const policyOf = (ask: ContractRetrievalAsk) => contractPolicyOf(ask, capabilities);
  const embedDocuments = (texts: readonly string[]) =>
    embeddings.embedDocuments(CONTRACT_EMBEDDING_MODEL, texts, { dimensions: CONTRACT_DIMENSIONS });
  const readArms = (q: string, given: Parameters<ContractSource["retrieve"]>[1]) => {
    const carried = carriedOf(scope, given);
    calls.push({ call: "retrieve", scopeId: carried.scopeId });
    return retrieveArmsOf(own, q, carried);
  };
  const retrieveBy: RagCaseContext["retrieveBy"] = (ask, query, options) =>
    throughRerank(target, calls, scope, query, options, (topK) =>
      retrievalByPolicy(
        policyOf(ask),
        capabilities,
        { embeddings: () => embeddings },
        { read: source.retrieve, arms: arms ? readArms : undefined },
        query,
        { topK, signal: options.signal, ...scopeOf(scope, options.scopeId, options.tenantId) },
      ),
    );
  return {
    reranked: target.rerank !== undefined,
    capabilities,
    declared,
    serves: (ask) => (declared || ask.mode === "lexical") && servesAsk(ask, capabilities, arms),
    retrieveBy,
    policyOf,
    embedded: () => embeddings.calls.flatMap((call) => call.texts),
    // a source that holds vectors gets the suite's concept vectors of the chunks it embeds
    indexOptions: !declared
      ? {}
      : {
          ...indexPolicyOf(capabilities, arms),
          ...(capabilities.dense === false ? {} : { embedDocuments }),
        },
  };
}

/** How a case's skip names what it needed. */
export const describeAsk = (ask: ContractRetrievalAsk): string =>
  ask.mode === "hybrid"
    ? `hybrid retrieval with ${ask.fusion ?? "rrf"} fusion`
    : `${ask.mode} retrieval`;

/** Whether a source serves what a case asks: the suite's concept vectors, the fusion natively or by its arms. */
export function servesAsk(
  ask: ContractRetrievalAsk,
  capabilities: RagCapabilities,
  arms: boolean,
): boolean {
  const lexical = capabilities.lexical.length > 0;
  const { dense } = capabilities;
  const vectors =
    dense === true ||
    (dense !== false &&
      (dense.maxDimensions === undefined || dense.maxDimensions >= CONTRACT_DIMENSIONS));
  if (ask.mode === "lexical") return lexical;
  if (ask.mode === "dense") return vectors;
  return lexical && vectors && (fusesNatively(capabilities, ask.fusion ?? "rrf") || arms);
}

/** The similarity the suite asks of a source: cosine, else the first it declares. */
export const similarityOf = (capabilities: RagCapabilities): RagSimilarity =>
  capabilities.dense === false || capabilities.dense === true
    ? "cosine"
    : (capabilities.dense.similarities?.includes("cosine") ?? true)
      ? "cosine"
      : (capabilities.dense.similarities?.[0] ?? "cosine");

/** The resolved policy of an ask, on the suite's concept vectors; enough candidates per arm for every case. */
export function contractPolicyOf(
  ask: ContractRetrievalAsk,
  capabilities: RagCapabilities,
): ResolvedRagRetrievalPolicy {
  const lexical = { language: DEFAULT_LEXICAL_LANGUAGE };
  const dense = {
    embeddingModel: CONTRACT_EMBEDDING_MODEL,
    dimensions: CONTRACT_DIMENSIONS,
    similarity: similarityOf(capabilities),
  };
  if (ask.mode === "lexical") return { mode: "lexical", lexical };
  if (ask.mode === "dense") return { mode: "dense", dense };
  const weights = ask.weights ?? { lexical: 1, dense: 1 };
  return {
    mode: "hybrid",
    lexical,
    dense,
    fusion:
      ask.fusion === "weighted"
        ? { strategy: "weighted", weights, normalization: "min-max" }
        : { strategy: "rrf", k: DEFAULT_RRF_K, weights },
    candidatesPerArm: WIDE * 4,
  };
}

/** What an index build is told of the policy: the widest the source serves (#1551). */
export function indexPolicyOf(
  capabilities: RagCapabilities,
  arms: boolean,
): { readonly retrieval?: ResolvedRagRetrievalPolicy } {
  for (const mode of ["hybrid", "dense"] as const)
    if (servesAsk({ mode }, capabilities, arms))
      return { retrieval: contractPolicyOf({ mode }, capabilities) };
  return {};
}

/** The retrieval options as the core hands them to a source: no scope id for a shared one. */
export const carriedOf = <T extends { readonly tenantId?: string; readonly scopeId?: string }>(
  scope: RagScope,
  options: T,
): T => {
  if (scope !== RagScope.Shared) return options;
  const rest = Object.fromEntries(
    Object.entries(options).filter(([key]) => key !== "tenantId" && key !== "scopeId"),
  );
  return rest as T;
};

/** A retrieval through the target's reranker when it has one (its candidates fetched), else as it is. */
export function throughRerank<TSource extends object>(
  target: RagSourceContractTarget<TSource>,
  calls: ObservedRagCall[],
  scope: RagScope,
  query: string,
  options: Parameters<ContractRetrieve>[1],
  fetch: (topK: number) => Promise<RagRetrieval>,
): Promise<RagRetrieval> {
  const { rerank } = target;
  if (rerank === undefined) return fetch(options.topK);
  return rerankedRetrieval(fetch, boundRerankerOf(target.name, rerank, calls), {
    query,
    topK: options.topK,
    signal: options.signal,
    ...scopeOf(scope, options.scopeId, options.tenantId),
  });
}

/** The scope id a call carries: none to a shared source, whoever asks. */
export const scopeOf = (
  scope: RagScope,
  scopeId: string,
  tenantId: string = scopeId,
): { readonly tenantId?: string; readonly scopeId?: string } =>
  scope === RagScope.Shared ? {} : { tenantId, scopeId };

/** The reranker as the suite's reranking calls it, each call's scope id recorded first. */
export const observedReranker = (
  by: ContractReranker,
  calls: ObservedRagCall[],
): ContractReranker => ({
  rerank: (query, candidates, options) => {
    calls.push({ call: "rerank", scopeId: options.scopeId });
    return by.rerank(query, candidates, options);
  },
});

/** The suite's reranking: the target's reranker under `FailStep`, each call observed. */
export const boundRerankerOf = (
  name: string,
  rerank: NonNullable<RagSourceContractTarget["rerank"]>,
  calls: ObservedRagCall[],
) =>
  ({
    rag: name,
    reranker: "contract-reranker",
    candidates: rerank.candidates,
    // a failing reranker fails the case — a fallback to the retrieval's order would pass it
    onFailure: RerankFailurePolicy.FailStep,
    source: { kind: "code", instance: () => observedReranker(rerank.by, calls) },
  }) as const;
