/**
 * #1551: the pipeline's dense and hybrid read on its own — the query's vector asked with the dense arm's model, its
 * `dimensions` and the `@Rag`'s provider only when named, under the call's signal; a lexical policy passed on as is;
 * native fusion or `retrieveArms` fused over `candidatesPerArm`; both arms' spend added once, absent when none.
 */
import { describe, expect, it } from "vitest";
import { retrievalByPolicy, type PolicyReaders } from "../../src/rag/hybrid-read.js";
import { resolvedRetrievalOf } from "../../src/rag/retrieval-policy.js";
import { DEFAULT_RAG_CAPABILITIES, type RagCapabilities } from "../../src/rag/capabilities.js";
import type { RagRetrieveOptions } from "../../src/rag/types.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { MockEmbeddings } from "../../src/testing/mock-embeddings.js";
import { usd } from "../../src/units/index.js";
import type { Class } from "../../src/components/injection.js";

const signal = new AbortController().signal;
const base: RagRetrieveOptions<unknown> = { topK: 2, signal, tenantId: "t", scopeId: "s" };
const hybrid = (dimensions: number) =>
  resolvedRetrievalOf({
    topK: 2,
    retrieval: {
      mode: "hybrid",
      dense: { embeddingModel: "m", dimensions },
      candidatesPerArm: 5,
    },
  });
const result = (id: string) => ({ id, source: id, text: id });
const record = (caller: string): UsageRecord => ({ caller }) as never;

/** A mock of model `m`, its calls listed. */
const mockOf = () => new MockEmbeddings(new Map([["m", () => [1, 0]]]));

/** Readers that record what each was asked. */
function readersOf(arms = true) {
  const asked: { call: string; options: RagRetrieveOptions<unknown> }[] = [];
  const readers: PolicyReaders = {
    read: (_q, options) => {
      asked.push({ call: "read", options });
      return Promise.resolve({ results: [result("r")] });
    },
    arms: arms
      ? (_q, options) => {
          asked.push({ call: "arms", options });
          return Promise.resolve({
            lexical: {
              results: [result("a"), result("b")],
              costUsd: usd(1),
              usage: [record("lex")],
            } as never,
            dense: { results: [result("b")], tokens: 3, usage: [record("dense")] } as never,
          });
        }
      : undefined,
  };
  return { asked, readers };
}

class NamedProvider {
  readonly named = true;
}

describe("#1551: the query's vector", () => {
  it("asked once of the dense arm's model, with its dimensions and the named provider, as a query", async () => {
    const mock = mockOf();
    const spied: unknown[] = [];
    const embeddings = Object.assign(Object.create(mock) as MockEmbeddings, {
      embedQuery: (model: string, text: string, options: unknown) => {
        spied.push([model, text, options]);
        return mock.embedQuery(model, text, {});
      },
    });
    const { readers, asked } = readersOf(false);
    await retrievalByPolicy(
      hybrid(2),
      DEFAULT_RAG_CAPABILITIES,
      { embeddings: () => embeddings, modelProvider: NamedProvider },
      readers,
      "q",
      base,
    );
    expect(spied).toStrictEqual([
      ["m", "q", { signal, dimensions: 2, modelProvider: NamedProvider }],
    ]);
    expect(asked[0]?.options.queryVector).toStrictEqual(Float32Array.from([1, 0]));
  });

  it("no dimensions and no provider are not asked when the @Rag names none", async () => {
    const spied: unknown[] = [];
    const mock = mockOf();
    const embeddings = Object.assign(Object.create(mock) as MockEmbeddings, {
      embedQuery: (model: string, text: string, options: unknown) => {
        spied.push(options);
        return mock.embedQuery(model, text, {});
      },
    });
    const dense = resolvedRetrievalOf({ topK: 2, embeddingModel: "m" });
    await retrievalByPolicy(
      dense,
      DEFAULT_RAG_CAPABILITIES,
      { embeddings: () => embeddings },
      readersOf().readers,
      "q",
      base,
    );
    expect(spied).toStrictEqual([{ signal }]);
  });

  it("a lexical policy embeds nothing and is passed on", async () => {
    const mock = mockOf();
    const { readers, asked } = readersOf();
    const lexical = resolvedRetrievalOf({ topK: 2 });
    await retrievalByPolicy(
      lexical,
      DEFAULT_RAG_CAPABILITIES,
      { embeddings: () => mock },
      readers,
      "q",
      base,
    );
    expect(mock.calls).toStrictEqual([]);
    expect(asked).toStrictEqual([{ call: "read", options: { ...base, retrieval: lexical } }]);
  });
});

describe("#1551: native fusion or the arms", () => {
  const native: RagCapabilities = { ...DEFAULT_RAG_CAPABILITIES, nativeFusion: ["rrf"] };

  it("a source that fuses the strategy itself is read once, with the policy and the vector", async () => {
    const { readers, asked } = readersOf();
    const found = await retrievalByPolicy(
      hybrid(2),
      native,
      { embeddings: mockOf },
      readers,
      "q",
      base,
    );
    expect(
      asked.map((one) => [one.call, one.options.topK, one.options.retrieval?.mode]),
    ).toStrictEqual([["read", 2, "hybrid"]]);
    expect(found.results).toStrictEqual([result("r")]);
  });

  it("a source without arms is read as it is: the stand-in of a test", async () => {
    const { readers, asked } = readersOf(false);
    await retrievalByPolicy(
      hybrid(2),
      DEFAULT_RAG_CAPABILITIES,
      { embeddings: mockOf },
      readers,
      "q",
      base,
    );
    expect(asked.map((one) => one.call)).toStrictEqual(["read"]);
  });

  it("the arms: candidatesPerArm each (or the call's topK when larger), fused to topK, their spend added once", async () => {
    const { readers, asked } = readersOf();
    const found = await retrievalByPolicy(
      hybrid(2),
      DEFAULT_RAG_CAPABILITIES,
      { embeddings: mockOf },
      readers,
      "q",
      base,
    );
    expect(
      asked.map((one) => [one.call, one.options.topK, one.options.tenantId, one.options.scopeId]),
    ).toStrictEqual([["arms", 5, "t", "s"]]);
    expect(found.results.map((one) => one.id)).toStrictEqual(["b", "a"]);
    expect(found).toMatchObject({ costUsd: 1, tokens: 3, usage: [record("lex"), record("dense")] });
    await retrievalByPolicy(
      hybrid(2),
      DEFAULT_RAG_CAPABILITIES,
      { embeddings: mockOf },
      readers,
      "q",
      { ...base, topK: 9 },
    );
    expect(asked[1]?.options.topK).toBe(9);
  });

  it("arms that cost nothing add no cost, tokens or usage", async () => {
    const readers: PolicyReaders = {
      read: () => Promise.reject(new Error("unused")),
      arms: () => Promise.resolve({ lexical: { results: [result("a")] }, dense: { results: [] } }),
    };
    const found = await retrievalByPolicy(
      hybrid(2),
      DEFAULT_RAG_CAPABILITIES,
      { embeddings: mockOf },
      readers,
      "q",
      base,
    );
    expect(found).toStrictEqual({ results: [{ ...result("a"), score: 1 / 61 }] });
    const tokensOnly: PolicyReaders = {
      read: () => Promise.reject(new Error("unused")),
      arms: () => Promise.resolve({ lexical: { results: [] }, dense: { results: [], tokens: 4 } }),
    };
    expect(
      await retrievalByPolicy(
        hybrid(2),
        DEFAULT_RAG_CAPABILITIES,
        { embeddings: mockOf },
        tokensOnly,
        "q",
        base,
      ),
    ).toStrictEqual({ results: [], tokens: 4 });
    const costOnly: PolicyReaders = {
      read: () => Promise.reject(new Error("unused")),
      arms: () =>
        Promise.resolve({ lexical: { results: [] }, dense: { results: [], costUsd: usd(2) } }),
    };
    expect(
      await retrievalByPolicy(
        hybrid(2),
        DEFAULT_RAG_CAPABILITIES,
        { embeddings: mockOf },
        costOnly,
        "q",
        base,
      ),
    ).toStrictEqual({ results: [], costUsd: 2 });
  });
});
