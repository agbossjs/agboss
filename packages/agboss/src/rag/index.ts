import "../polyfills/symbol-metadata.js";

/**
 * Knowledge bases (RAG): `@Rag` on a `RagSource`, the search DTOs, the reranker decorator and the
 * reference source (Wiki → Knowledge bases). A reranker's author needs this entry only.
 */
export { Rag, type RagOptions } from "../components/decorators.js";
export {
  RagQueryDto,
  RagSearchResultDto,
  RagSearchResultsDto,
  RagSourceReferenceDto,
} from "./dto.js";
export { RagSource } from "./rag-source.js";
export { EmptyIndexPolicy, RagScope, RerankFailurePolicy } from "./types.js";
export type {
  RagArmRetrievals,
  RagDeleteOptions,
  RagEmptyOptions,
  RagIndexOptions,
  RagIndexReport,
  RagRetrieval,
  RagRetrieveOptions,
  RagSearchOptions,
  RerankOptions,
  RerankResult,
} from "./types.js";
export {
  RagReranker,
  type CodeRagRerankerOptions,
  type ModelRagRerankerOptions,
  type RagRerankerOptions,
} from "./reranker.decorator.js";
export { SqliteFtsRagSource, type SqliteFtsOptions } from "./sqlite-fts.js";
export { DEFAULT_RAG_CAPABILITIES, type RagCapabilities } from "./capabilities.js";
export { fuseRetrievals, type RagRetrievalArms } from "./fusion.js";
export { CompositeHybridRagSource, type CompositeHybridParts } from "./composite-hybrid-source.js";
export {
  DEFAULT_LEXICAL_LANGUAGE,
  DEFAULT_RRF_K,
  type RagDenseMode,
  type RagFusionNormalization,
  type RagFusionPolicy,
  type RagFusionStrategy,
  type RagFusionWeights,
  type RagLexicalKind,
  type RagLexicalMode,
  type RagRetrievalMode,
  type RagRetrievalPolicy,
  type RagSimilarity,
  type ResolvedRagDense,
  type ResolvedRagFusionPolicy,
  type ResolvedRagLexical,
  type ResolvedRagRetrievalPolicy,
} from "./retrieval-policy.js";
export type { SqliteFtsDirectory, SqliteFtsDirectoryKey } from "./sqlite-fts-directory.js";
export {
  Embeddings,
  type EmbedOptions,
  type EmbeddedBatch,
  type EmbeddedQuery,
} from "../components/embeddings.js";
