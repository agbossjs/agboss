---
section: Added
issue: 1519
---

**`ModelKind.Embeddings`: embeddings drivers, the injectable `Embeddings`, and `@Rag({ embeddingModel, dimensions })`**
(#1519): three zero-SDK drivers — `OpenAiCompatibleEmbeddingsDriver` (`/embeddings`: OpenAI, Ollama, vLLM, TEI,
LiteLLM), `GeminiEmbeddingsDriver` (AI Studio's `batchEmbedContents`) and `VertexGeminiEmbeddingsDriver` (Vertex AI's
`predict`, signed in as the Gemini driver is) — serve a `ModelKind.Embeddings` `@ModelProvider`, which takes
`timeout` and no `maxStreamDuration` (and no `fallback`). `deps: [Embeddings]` gives `embed(model, texts, options)`,
`embedQuery` and `embedDocuments`: texts split into requests of the driver's `maxBatchSize` (default 100), every
request under the provider's retry policy, rate limit and breaker, its vectors checked (order, finite numbers, the
`dimensions` asked), its input tokens priced from the provider's table and charged to the step or the tool call at
once — inside a `@Rag`'s `retrieve` / `index`, by the pipeline, once. Each request's worst case (one token per UTF-8
byte) is checked against the budgets before it is sent, so the request that would exhaust one is never sent
(`LimitError.Budget`); a model with no price is never sent either (`ConfigError.ModelCost`, `model.no-price` at
start). `@Rag({ embeddingModel, dimensions, embeddingProvider? })` is checked at assembly — the one embeddings
provider that serves the model, else `[model.unserved-embedding-model]`; a chat provider named for it
`[model.incompatible-provider]`; `[rag.invalid-dimensions]` — and is a model use `ragEmbeddings.<rag>`, in
`describe`, `configHash` and the build manifest (`<workflow>/embeddings:<rag>`). Tests: `mockEmbeddings(model,
deterministicHashVector(n))` and VCR cassettes that record and replay embeddings batches. `ragSourceContract` adds
three cases: deterministic `${source}#${chunkIndex}` ids, and `deleteScope` of one scope and of a whole tenant. A
source of a `Tenant`, `Owner` or `Custom` scope without `deleteScope`, or whose results carry no such ids, now fails
those cases.
