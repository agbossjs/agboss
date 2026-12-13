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
      "src/rag/embedding-checks.ts",
      "src/components/index-embeddings.ts",
    ],
  };
}
