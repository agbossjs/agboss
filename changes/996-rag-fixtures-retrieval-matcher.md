---
section: Added
issue: 996
---

**`testUnit(Rag, { documents })` answers from inline documents, and `toMatchRetrieval` checks what a retrieval found** (#996): `documents: [{ id, source, text, title?, url?, metadata?, tenantId?, scopeId? }]` replaces only the read of the knowledge base's source with an in-memory SQLite FTS5 index (the chunking, query and BM25 of `SqliteFtsRagSource`); the class is still created by its container, and the scope (`Shared`, `Tenant`, `Owner`, `Custom`), the reranker and the spend stay the pipeline's — a passage is found only by the scope of the call. `expect(run).toMatchRetrieval({ requiredDocIds, requiredSources, forbiddenDocIds, minRecallAtK, k })` takes a `testUnit(Rag)` run or its results; the pure `evaluateRetrieval(results, expectation)` behind it (`RetrievalExpectation`, `RetrievalEvaluation`) judges the first `k` results, `forbiddenDocIds` strictly, `requiredDocIds` all of them unless `minRecallAtK` in `(0, 1]` relaxes it; a malformed expectation is a `TestSetupError`.
