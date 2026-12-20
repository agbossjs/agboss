---
section: Changed
issue: 1732
---

**Embeddings: no implicit batch size, no per-model one** (#1732): the framework hardcodes no model limits. Vertex AI's
`VertexGeminiEmbeddingsDriver` no longer sends 1 text a request for a `gemini-embedding-*` model and 250 for the others,
and the default of 100 texts a request that every embeddings driver had is gone too. **Behaviour change:** without
`maxBatchSize`, all the texts of one `embed` call go in one request (a bulk `@Rag` index build included); a provider
that takes fewer refuses it, as a typed error with its HTTP `status` (`EmbeddingsApiError`, `GeminiApiError` on AI
Studio and Vertex AI). Migration: set `maxBatchSize` on the driver to your model's ceiling (`1` for Vertex AI's
`gemini-embedding-001`) to keep chunking; a longer list is then split into requests of at most that many.
