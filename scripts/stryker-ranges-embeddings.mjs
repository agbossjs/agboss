// The shard of embeddings (#1519): the three embeddings drivers' wire, the service that splits, checks and charges
// each request, its pricing that fails closed, the assembly checks of a @Rag's embedding settings and the $0 mocks.
// A vector paired with another text, a request sent past a budget or without a price, a token left out of the bill or
// charged twice is a payment that is wrong: no mutant lives.

/**
 * The `embeddings` shard (#1519): every file of `src/models/embeddings/` whole (the drivers, the lazy handler, the
 * wire of OpenAI-compatible servers, AI Studio and Vertex AI, the reading of vectors and tokens, the batched run with
 * its budget check), the injectable `Embeddings` and its rag-scope spend (`components/embeddings.ts`), the gateway's
 * priced call (`llm/embedding-call.ts`), the assembly checks (`rag/embedding-checks.ts`) and the CLI index's services
 * (`components/index-embeddings.ts`). `mockEmbeddings` is a test helper (`src/testing/`, reviewed as not sharded).
 */
export function embeddingsShard() {
  return {
    configFile: "vitest.mutation-embeddings.config.ts",
    mutate: [
      "src/models/embeddings/*.ts",
      "src/components/embeddings.ts",
      "src/llm/embedding-call.ts",
      // review 0.1.4 I-4: the spend a failed call had billed, carried to the one place that reports it
      "src/finops/embedding-spend.ts",
      "src/rag/embedding-checks.ts",
      "src/components/index-embeddings.ts",
    ],
  };
}

/**
 * The `rag-hybrid` shard (#1551): hybrid retrieval — the resolved policy and its defaults, a source's capabilities,
 * the assembly checks that refuse what a backend cannot serve, the core's reference fusion (RRF and weighted, its
 * deterministic order), the pipeline's dense and hybrid read (the query embedded once, native fusion or the arms
 * fused) and `CompositeHybridRagSource`. A fused list that mixes two scopes, a ranking that depends on the run, a
 * hybrid `@Rag` run lexical-only or a query embedded twice is a wrong answer or a wrong bill: no mutant lives.
 */
export function ragHybridShard() {
  return {
    configFile: "vitest.mutation-rag-hybrid.config.ts",
    mutate: [
      "src/rag/retrieval-policy.ts",
      "src/rag/capabilities.ts",
      "src/rag/retrieval-checks.ts",
      "src/rag/retrieval-shape-checks.ts",
      "src/rag/fusion.ts",
      "src/rag/hybrid-read.ts",
      "src/rag/composite-hybrid-source.ts",
      // #1477: what tells a kept search from another one
      "src/rag/search-identity.ts",
      // an index nobody built told from a search that matches nothing, and the rule that a source can tell
      "src/rag/empty-index.ts",
      "src/rag/empty-index-checks.ts",
      "src/rag/loaded-read.ts",
      "src/rag/composite-empty.ts",
    ],
  };
}
