/**
 * #1551 AC3: `ragSourceContract` over the hybrid sources of the core — `InMemoryVectorRagSource` (native fusion)
 * and `CompositeHybridRagSource` (SQLite FTS5 words + in-memory vectors, fused by the core over `retrieveArms`) — in
 * every scope, and through a reranker: hybrid recall, cross-tenant `cosine = 1.0` isolation, both fusions' weights,
 * the `$0` unchanged re-index, `${source}#${chunkIndex}` expectations and `deleteScope`. `SqliteFtsRagSource` runs
 * the same suite in `sqlite-fts.contract.test.ts`, its dense and hybrid cases skipped by its capabilities.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompositeHybridRagSource, SqliteFtsRagSource } from "../../src/rag/index.js";
import { RagScope, type RerankResult, type RerankerHandler } from "../../src/rag/types.js";
import { InMemoryVectorRagSource } from "../../src/testing/in-memory-vector-rag.js";
import {
  ragSourceContract,
  type RagSourceContractTarget,
} from "../../src/testing/contracts/index.js";
import { usd } from "../../src/units/index.js";

/** The scope key a case's documents go under: none for a shared corpus. */
const keyOf = (scope: RagScope, scopeId: string, tenantId: string) =>
  scope === RagScope.Shared ? {} : { tenantId, scopeId };

const SCOPES = [RagScope.Tenant, RagScope.Owner, RagScope.Custom, RagScope.Shared] as const;

for (const scope of SCOPES) {
  ragSourceContract({
    name: `InMemoryVectorRagSource (${scope})`,
    scope,
    source: () => new InMemoryVectorRagSource(),
    documents: (source, scopeId, documents, tenantId) => {
      source.put(keyOf(scope, scopeId, tenantId), documents);
      return Promise.resolve();
    },
  } satisfies RagSourceContractTarget<InMemoryVectorRagSource>);
}

/** A composite's parts: a SQLite index over a folder per scope, and its in-memory vectors. */
interface Parts {
  readonly vectors: InMemoryVectorRagSource;
  readonly folders: Map<string, string>;
  readonly root: string;
}
const partsOf = new WeakMap<CompositeHybridRagSource, Parts>();

const compositeTarget = (scope: RagScope): RagSourceContractTarget<CompositeHybridRagSource> => ({
  name: `CompositeHybridRagSource (${scope})`,
  scope,
  source: async () => {
    const root = await mkdtemp(join(tmpdir(), "hybrid-contract-"));
    const folders = new Map<string, string>();
    const vectors = new InMemoryVectorRagSource();
    const words = new SqliteFtsRagSource({
      directory: ({ tenantId, scopeId }) =>
        folders.get(JSON.stringify([tenantId ?? null, scopeId ?? null])),
      path: join(root, "index.sqlite"),
    });
    const composite = new CompositeHybridRagSource({ lexical: words, dense: vectors });
    partsOf.set(composite, { vectors, folders, root });
    return composite;
  },
  documents: async (composite, scopeId, documents, tenantId) => {
    const parts = partsOf.get(composite);
    if (parts === undefined) throw new Error("no parts");
    const key = keyOf(scope, scopeId, tenantId);
    const pair = JSON.stringify([key.tenantId ?? null, key.scopeId ?? null]);
    const folder = parts.folders.get(pair) ?? join(parts.root, `s${String(parts.folders.size)}`);
    parts.folders.set(pair, folder);
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    for (const document of documents) await writeFile(join(folder, document.source), document.text);
    parts.vectors.put(key, documents);
  },
});

for (const scope of SCOPES) ragSourceContract(compositeTarget(scope));

/** A code reranker that reverses the candidates it is given: a fused order is reranked after the fusion. */
const reversing: RerankerHandler = {
  rerank: (_query, candidates, { topK }): Promise<RerankResult> =>
    Promise.resolve({ results: [...candidates].reverse().slice(0, topK), costUsd: usd(0) }),
};

ragSourceContract({
  ...compositeTarget(RagScope.Tenant),
  name: "CompositeHybridRagSource + code reranker",
  rerank: { by: reversing, candidates: 20 },
});
ragSourceContract({
  name: "InMemoryVectorRagSource + code reranker",
  source: () => new InMemoryVectorRagSource(),
  documents: (source, scopeId, documents, tenantId) => {
    source.put({ tenantId, scopeId }, documents);
    return Promise.resolve();
  },
  rerank: { by: reversing, candidates: 20 },
});
