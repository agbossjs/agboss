---
section: Added
issue: 1551
---

**Provider-neutral hybrid retrieval: `@Rag({ retrieval })`, `RagCapabilities`, `fuseRetrievals` and
`CompositeHybridRagSource`** (#1551): a knowledge base retrieves by words (`{ mode: "lexical" }`, the default — a
`@Rag` that declares nothing is unchanged), by meaning (`{ mode: "dense", dense: { embeddingModel, dimensions,
similarity? } }`; `@Rag({ embeddingModel, dimensions })` is its shorthand) or both fused (`{ mode: "hybrid", lexical?,
dense, fusion?, candidatesPerArm? }`: `rrf` with `k = 60` and weights 1 / 1 by default, or `weighted` with `min-max` /
`rank` normalization). The core embeds the query once (`RagRetrieveOptions.queryVector`, charged once under
`rag:<name>`, budget-checked before it is sent, refused without a price) and hands the resolved policy to the source
(`retrieval`); an index build gets `embedDocuments`, so a backend embeds only its changed chunks. A source declares
`static readonly capabilities: RagCapabilities` (`SqliteFtsRagSource`: `{ lexical: ["bm25", "full-text"], dense:
false, metadataFilter: false }`); `agboss check` refuses what it does not serve — `[rag.unsupported-capability]`,
`[rag.invalid-fusion]`, `[rag.invalid-retrieval]` (exit 3) — so a hybrid `@Rag` is never run lexical-only, and a
`filter` on a source without `metadataFilter` is refused at run time. A source that fuses natively runs the fusion in
`retrieve`; otherwise the core fuses its `retrieveArms` with the deterministic `fuseRetrievals` (exported from
`@agboss/core/rag`), and `CompositeHybridRagSource({ lexical, dense })` combines two single-modality sources that way.
The `@RagReranker` reranks the fused list. `describe` prints the retrieval, the config entry and `configHash` carry
it, the dense arm is a model use (`ragEmbeddings.<rag>`), and a search's `RagCallRecord` adds `retrievalMode` and
`fusion`. `ragSourceContract` adds capability-gated dense and hybrid cases (hybrid recall, cross-tenant isolation at
cosine 1.0, both fusions' weights, the `$0` unchanged re-index, `RetrievalExpectation` parity, `deleteScope` of the
vectors) on the suite's own vectors, and `InMemoryVectorRagSource` (`@agboss/core/testing`) passes them at `$0`.
A source that injected `Embeddings` to embed the query itself should read `options.queryVector` instead.
