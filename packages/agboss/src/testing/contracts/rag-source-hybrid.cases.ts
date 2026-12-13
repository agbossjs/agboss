import { expect } from "vitest";
import { evaluateRetrieval } from "../../rag/retrieval-evaluation.js";
import { RagScope } from "../../rag/types.js";
import {
  DOCS,
  liveSignal,
  TENANT_A,
  TENANT_B,
  textsOf,
  WIDE,
  type ContractRetrievalAsk,
  type RagCaseContext,
  type RagContractCase,
} from "./rag-source-data.js";

/**
 * The dense and hybrid cases of the RAG source contract (#1551): each runs only on a source whose `static
 * capabilities` serve what it asks (else it is skipped, saying why) — the query embedded by the suite's concept
 * vectors, a hybrid retrieval fused by the source (`nativeFusion`) or by the core over its `retrieveArms`.
 */

const PER_TENANT = [RagScope.Tenant, RagScope.Owner, RagScope.Custom] as const;
const EITHER = [...PER_TENANT, RagScope.Shared] as const;

const RRF: ContractRetrievalAsk = { mode: "hybrid", fusion: "rrf" };
const WEIGHTED: ContractRetrievalAsk = { mode: "hybrid", fusion: "weighted" };
const DENSE: ContractRetrievalAsk = { mode: "dense" };

/** A scope of tenant A's and one of tenant B's: the tenants' own, or one owner id in each (an owner is unique within a tenant only). */
const twoTenantScopes = (scope: RagScope) =>
  scope === RagScope.Tenant
    ? { a: { scopeId: TENANT_A, tenantId: TENANT_A }, b: { scopeId: TENANT_B, tenantId: TENANT_B } }
    : { a: { scopeId: "alice", tenantId: TENANT_A }, b: { scopeId: "alice", tenantId: TENANT_B } };

/** The sources of a retrieval's results, in order. */
const sourcesOf = (results: readonly { readonly source: string }[]): readonly string[] =>
  results.map((result) => result.source);

/** A code only words find, a meaning only vectors find, and a passage about neither. */
const RECALL_DOCS = [
  { source: "code.md", text: "Error code zx41 locks the vault door." },
  { source: "tyres.md", text: "Every automobile needs new tyres each winter." },
  { source: "soup.md", text: "The cafeteria serves soup on Fridays." },
];
const RECALL_QUERY = "zx41 car";

const hybridRecall = (ask: ContractRetrievalAsk): RagContractCase => ({
  scopes: EITHER,
  needs: ask,
  name: `#1551: hybrid recall (${ask.fusion ?? "rrf"}) — the exact keyword's passage and the zero-overlap meaning's passage are both found, each by its own arm`,
  run: async ({ fill, retrieveBy, serves }) => {
    await fill(TENANT_A, RECALL_DOCS);
    const signal = liveSignal();
    const { results } = await retrieveBy(ask, RECALL_QUERY, {
      topK: WIDE,
      scopeId: TENANT_A,
      signal,
    });

    expect(sourcesOf(results)).toEqual(expect.arrayContaining(["tyres.md", "code.md"]));
    // the meaning is no word of the query: words alone never find it
    if (serves({ mode: "lexical" })) {
      const words = await retrieveBy({ mode: "lexical" }, RECALL_QUERY, {
        topK: WIDE,
        scopeId: TENANT_A,
        signal,
      });
      expect(sourcesOf(words.results)).not.toContain("tyres.md");
    }
  },
});

/** Every retrieval a source serves that reads vectors: dense, and hybrid by each fusion. */
function vectorAsks(serves: RagCaseContext["serves"]): readonly ContractRetrievalAsk[] {
  return [DENSE, RRF, WEIGHTED].filter((ask) => serves(ask));
}

const vectorIsolation: RagContractCase = {
  scopes: PER_TENANT,
  needs: DENSE,
  name: "#1551: cross-tenant vector isolation — tenant B's passage whose vector equals tenant A's query (cosine 1.0) is never returned to A, by dense or hybrid retrieval; B finds it first",
  run: async ({ fill, retrieveBy, serves, scope }) => {
    const query = "Where is the strongbox key kept?";
    const { a, b } = twoTenantScopes(scope);
    await fill(a.scopeId, [{ source: "hours.md", text: "The office opens at nine." }], a.tenantId);
    await fill(b.scopeId, [{ source: "secret.md", text: query }], b.tenantId);
    const signal = liveSignal();

    for (const ask of vectorAsks(serves)) {
      const asA = await retrieveBy(ask, query, { topK: WIDE, ...a, signal });
      const asB = await retrieveBy(ask, query, { topK: WIDE, ...b, signal });
      const leaked = asA.results.filter((r) => r.source === "secret.md" || r.text === query);
      expect({ ask, leaked }, "tenant A was given tenant B's passage").toEqual({ ask, leaked: [] });
      expect({ ask, first: asB.results[0]?.text }).toEqual({ ask, first: query });
    }
  },
};

/** A passage only words find, one only vectors find. */
const WEIGHT_DOCS = [
  { source: "words.md", text: "Report zx41 filed." },
  { source: "meaning.md", text: "Automobile tyres." },
];

/** The first source of a hybrid retrieval of the weight docs under `ask`. */
async function firstUnder(
  context: RagCaseContext,
  ask: ContractRetrievalAsk,
): Promise<string | undefined> {
  const { results } = await context.retrieveBy(ask, RECALL_QUERY, {
    topK: 2,
    scopeId: TENANT_A,
    signal: liveSignal(),
  });
  return results[0]?.source;
}

const fusionWeights = (fusion: "rrf" | "weighted"): RagContractCase => ({
  scopes: EITHER,
  needs: { mode: "hybrid", fusion },
  name: `#1551: ${fusion} weights — lexical 1 / dense 0 puts the words' passage first, 0 / 1 the meaning's; equal weights give the same order every time`,
  run: async (context) => {
    await context.fill(TENANT_A, WEIGHT_DOCS);
    const ask = (lexical: number, dense: number): ContractRetrievalAsk => ({
      mode: "hybrid",
      fusion,
      weights: { lexical, dense },
    });

    // a reranker re-orders what the fusion gave: the fusion's own order is read without one
    if (!context.reranked) {
      expect(await firstUnder(context, ask(1, 0))).toBe("words.md");
      expect(await firstUnder(context, ask(0, 1))).toBe("meaning.md");
    }
    const order = async () =>
      sourcesOf(
        (
          await context.retrieveBy(ask(1, 1), RECALL_QUERY, {
            topK: WIDE,
            scopeId: TENANT_A,
            signal: liveSignal(),
          })
        ).results,
      );
    const first = await order();
    expect(first.length).toBe(2);
    expect(await order()).toEqual(first);
  },
});

const unchangedReindex: RagContractCase = {
  scopes: EITHER,
  needs: DENSE,
  name: "#1551: $0 re-index — an unchanged document is never embedded again; a changed one alone is",
  run: async ({ fill, embedded }) => {
    await fill(TENANT_A, DOCS);
    const first = embedded().length;
    expect(first, "the documents were embedded once").toBeGreaterThan(0);

    await fill(TENANT_A, DOCS);
    expect(embedded().length, "an unchanged re-index embedded again").toBe(first);
    await fill(TENANT_A, [
      ...DOCS.slice(0, 1),
      { source: "oncall.md", text: "On-call leave starts at once." },
    ]);
    expect(embedded().slice(first)).toEqual(["On-call leave starts at once."]);
  },
};

const expectationParity = (ask: ContractRetrievalAsk): RagContractCase => ({
  scopes: EITHER,
  needs: ask,
  name: `#1551: a RetrievalExpectation over \`\${source}#\${chunkIndex}\` ids passes on a ${ask.mode} retrieval as on a lexical one`,
  run: async ({ fill, retrieveBy }) => {
    await fill(TENANT_A, RECALL_DOCS);
    const { results } = await retrieveBy(ask, RECALL_QUERY, {
      topK: 3,
      scopeId: TENANT_A,
      signal: liveSignal(),
    });
    const required = ask.mode === "dense" ? ["tyres.md#0"] : ["code.md#0", "tyres.md#0"];

    expect(evaluateRetrieval(results, { requiredDocIds: required })).toMatchObject({
      pass: true,
      missingDocIds: [],
    });
  },
});

const hybridErasure: RagContractCase = {
  scopes: PER_TENANT,
  needs: DENSE,
  name: "#1551: deleteScope erases a scope's vectors too — its passages are found by no dense or hybrid retrieval; another tenant's stay",
  run: async (context) => {
    const { fill, retrieveBy, serves, source, scope } = context;
    if (source.deleteScope === undefined)
      throw new Error(
        "the source has no deleteScope: a source of a Tenant, Owner or Custom scope implements it (#1471)",
      );
    const { a, b } = twoTenantScopes(scope);
    const query = "the strongbox";
    await fill(a.scopeId, [{ source: "a.md", text: "The strongbox of A." }], a.tenantId);
    await fill(b.scopeId, [{ source: "b.md", text: "The strongbox of B." }], b.tenantId);

    // each scope read once before the erasure: a source that builds a scope on its first read has built it
    for (const ask of vectorAsks(serves))
      for (const at of [a, b])
        expect(
          (await retrieveBy(ask, query, { topK: WIDE, ...at, signal: liveSignal() })).results
            .length,
        ).toBeGreaterThan(0);

    await source.deleteScope({ tenantId: TENANT_A, scope });

    for (const ask of vectorAsks(serves)) {
      const signal = liveSignal();
      expect(textsOf((await retrieveBy(ask, query, { topK: WIDE, ...a, signal })).results)).toEqual(
        [],
      );
      expect(textsOf((await retrieveBy(ask, query, { topK: WIDE, ...b, signal })).results)).toEqual(
        ["The strongbox of B."],
      );
    }
  },
};

/** The dense and hybrid cases, in the order the suite registers them. */
export const HYBRID_CASES: readonly RagContractCase[] = [
  hybridRecall(RRF),
  hybridRecall(WEIGHTED),
  vectorIsolation,
  fusionWeights("rrf"),
  fusionWeights("weighted"),
  unchangedReindex,
  expectationParity(DENSE),
  expectationParity(RRF),
  hybridErasure,
];
