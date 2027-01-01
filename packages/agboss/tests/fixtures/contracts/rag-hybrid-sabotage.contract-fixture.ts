// #1551 AC3 — the dense and hybrid cases of the RAG source contract run on the sound in-memory hybrid source and
// on one broken way per rule; tests/testing/contracts/rag-hybrid-sabotage.test.ts reads which cases each fails.
import {
  canDeleteScope,
  deleteScopeOf,
  indexOf,
  isEmptyOf,
  retrieveOf,
  RagSource,
} from "../../../src/rag/rag-source.js";
import type {
  RagDeleteOptions,
  RagEmptyOptions,
  RagIndexOptions,
  RagIndexReport,
  RagRetrieval,
  RagRetrieveOptions,
  RagScopeKey,
} from "../../../src/rag/types.js";
import {
  InMemoryVectorRagSource,
  type InMemoryRagDocument,
} from "../../../src/testing/in-memory-vector-rag.js";
import {
  ragSourceContract,
  type RagSourceContractTarget,
} from "../../../src/testing/contracts/index.js";

/** A target over a source made by `make`, its documents put by scope. */
const targetOf = <T extends { put(key: RagScopeKey, docs: readonly InMemoryRagDocument[]): void }>(
  name: string,
  make: () => T,
): RagSourceContractTarget<T & object> => ({
  name,
  source: () => make(),
  documents: (source, scopeId, documents, tenantId) => {
    source.put({ tenantId, scopeId }, documents);
    return Promise.resolve();
  },
});

/** Words by scope, but every scope's vectors in one pile: a dense read crosses tenants. */
class LeakyVectors extends RagSource {
  static readonly capabilities = InMemoryVectorRagSource.capabilities;
  private readonly scoped = new InMemoryVectorRagSource();
  private readonly everyone = new InMemoryVectorRagSource();
  private readonly all = new Map<string, readonly InMemoryRagDocument[]>();

  put(key: RagScopeKey, documents: readonly InMemoryRagDocument[]): void {
    this.scoped.put(key, documents);
    this.all.set(JSON.stringify([key.tenantId, key.scopeId]), documents);
    this.everyone.put(
      {},
      [...this.all.entries()].flatMap(([at, docs]) =>
        docs.map((doc) => ({ ...doc, source: `${at}/${doc.source}` })),
      ),
    );
  }

  protected override async index(options: RagIndexOptions): Promise<RagIndexReport> {
    const { tenantId: _t, scopeId: _s, ...shared } = options;
    const { embedDocuments: _e, ...words } = options;
    // the vectors embedded once, in the shared pile; the words kept by scope
    await indexOf(this.everyone, shared);
    const report = await indexOf(this.scoped, words);
    if (report === undefined) throw new Error("the in-memory source indexes");
    return report;
  }

  protected override retrieve(query: string, options: RagRetrieveOptions): Promise<RagRetrieval> {
    if (options.retrieval === undefined || options.retrieval.mode === "lexical")
      return retrieveOf(this.scoped, query, options);
    const { tenantId: _t, scopeId: _s, ...shared } = options;
    return retrieveOf(this.everyone, query, shared).then(({ results }) => ({
      results: results.map((one) => {
        const source = one.source.split("/").pop() ?? one.source;
        return {
          text: one.text,
          source,
          id: `${source}#0`,
          ...(one.score === undefined ? {} : { score: one.score }),
        };
      }),
    }));
  }

  protected override isEmpty({ retrieval: _r, ...scope }: RagEmptyOptions): Promise<boolean> {
    return isEmptyOf(this.scoped, scope);
  }

  protected override deleteScope(options: RagDeleteOptions): Promise<number> {
    if (!canDeleteScope(this.scoped)) return Promise.resolve(0);
    return deleteScopeOf(this.scoped, options);
  }
}

/** Embeds every document again on every index build: a re-index is never `$0`. */
class ReEmbeds extends InMemoryVectorRagSource {
  protected override async index(options: RagIndexOptions): Promise<RagIndexReport> {
    await options.embedDocuments?.(["an unchanged document, embedded again"]);
    return super.index(options);
  }
}

/** Fuses with weights 1 / 1 whatever the policy says. */
class IgnoresWeights extends InMemoryVectorRagSource {
  protected override retrieve(query: string, options: RagRetrieveOptions): Promise<RagRetrieval> {
    const policy = options.retrieval;
    if (policy?.mode !== "hybrid") return super.retrieve(query, options);
    return super.retrieve(query, {
      ...options,
      retrieval: { ...policy, fusion: { ...policy.fusion, weights: { lexical: 1, dense: 1 } } },
    });
  }
}

ragSourceContract(targetOf("sound hybrid", () => new InMemoryVectorRagSource()));
ragSourceContract(targetOf("leaks vectors across tenants", () => new LeakyVectors()));
ragSourceContract(targetOf("re-embeds unchanged documents", () => new ReEmbeds()));
ragSourceContract(targetOf("ignores the fusion's weights", () => new IgnoresWeights()));
