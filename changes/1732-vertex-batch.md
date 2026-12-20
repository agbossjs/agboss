---
section: Changed
issue: 1732
---

**Vertex AI embeddings: no per-model default batch size** (#1732): `VertexGeminiEmbeddingsDriver` sent 1 text a request
for a `gemini-embedding-*` model and 250 for the others. The framework hardcodes no model limits, so both are gone: a
Vertex AI model gets the default of every embeddings driver (100), the provider's refusal of a batch comes back as the
typed error (`GeminiApiError` on Vertex AI) with its HTTP `status`, and a model that takes fewer texts a request is served by setting
`maxBatchSize` (`VertexGeminiEmbeddingsDriver({ ..., maxBatchSize: 1 })`). Migration: set `maxBatchSize: 1` on a
Vertex AI provider of `gemini-embedding-001`.
