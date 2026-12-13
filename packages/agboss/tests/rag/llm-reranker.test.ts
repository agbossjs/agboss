/**
 * #703 AC1 — the core's LLM reranker: the model names candidates by number; numbers out of range or
 * repeated are dropped, the unranked follow in retrieval order, `topK` cut; a reply with no ranking
 * is a failure that keeps the call's spend; the reranker is a subset of the candidates, never more.
 */
import { AIMessage } from "../../src/langchain-adapter/index.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { describe, expect, it } from "vitest";
import {
  modelRerankerOf,
  rankedCandidates,
  rankingOf,
  RerankReplyError,
} from "../../src/rag/llm-reranker.js";
import type { ModelBinding } from "../../src/llm/registry.js";
import { usd } from "../../src/units/index.js";

const candidates = ["a", "b", "c", "d"].map((name) => ({ source: `${name}.md`, text: name }));
const options = { topK: 3, tenantId: "default", signal: new AbortController().signal };
const bindingOf = (reply: string): ModelBinding => ({
  model: new FakeListChatModel({ responses: [reply] }),
  settings: {
    model: "test/reranker",
    temperature: 0,
    maxTokens: 256,
    price: { inputPerMillion: usd(1), outputPerMillion: usd(2) },
  },
});

describe("#703: the LLM reranker's reply", () => {
  it("rankingOf: the numbers in range, each once; JSON around prose; none → undefined", () => {
    expect(rankingOf('Here: {"ranking":[3,3,9,0,1,2.5]}', 4)).toEqual([3, 1]);
    expect(rankingOf('{"ranking":[]}', 4)).toEqual([]);
    expect(rankingOf("no json", 4)).toBeUndefined();
    expect(rankingOf('{"order":[1]}', 4)).toBeUndefined();
    expect(rankingOf("{not json}", 4)).toBeUndefined();
  });

  it("rankedCandidates: the ranked first, the rest in retrieval order, topK of them, scored best first", () => {
    const ranked = rankedCandidates(candidates, [4, 2], 3);

    expect(ranked.map((c) => c.source)).toEqual(["d.md", "b.md", "a.md"]);
    expect(ranked.map((c) => c.score)).toEqual([1, 2 / 3, 1 / 3]);
  });

  it("one call: the reranked topK, the call's usage under reranker:<name>", async () => {
    const reranker = modelRerankerOf("docs-reranker", bindingOf('{"ranking":[3]}'));

    const reranking = await reranker.rerank("q", candidates, options);

    expect(reranking.results.map((c) => c.source)).toEqual(["c.md", "a.md", "b.md"]);
  });

  it("a reply with no ranking: RerankReplyError, its spend kept", async () => {
    const reranker = modelRerankerOf("docs-reranker", bindingOf("I cannot rank these."));

    const failed = await reranker.rerank("q", candidates, options).catch((e: unknown) => e);

    expect(failed).toBeInstanceOf(RerankReplyError);
    expect((failed as RerankReplyError).usage[0]).toMatchObject({
      caller: "reranker:docs-reranker",
    });
  });

  it("the model reads the query and the numbered candidates", async () => {
    const model = new FakeListChatModel({ responses: ['{"ranking":[1]}'] });
    const seen: string[] = [];
    const spying = Object.assign(model, {
      invoke: async (...args: Parameters<typeof model.invoke>) => {
        seen.push(JSON.stringify(args[0]));
        return Promise.resolve(new AIMessage('{"ranking":[1]}'));
      },
    });
    const reranker = modelRerankerOf("docs-reranker", {
      model: spying,
      settings: {
        model: "test/reranker",
        temperature: 0,
        maxTokens: 256,
        price: { inputPerMillion: usd(1), outputPerMillion: usd(2) },
      },
    });

    await reranker.rerank("when?", candidates, options);

    expect(seen[0]).toContain("Query: when?");
    expect(seen[0]).toContain("[2] (b.md) b");
  });
});

describe("#1299: a model reranker's prompt", () => {
  it("is told to the model after the ranking task", async () => {
    const seen: string[] = [];
    const binding = bindingOf('{"ranking":[1]}');
    const model = binding.model;
    const invoke = model.invoke.bind(model);
    model.invoke = ((messages: { content: unknown }[], ...rest: unknown[]) => {
      seen.push(messages.map((message) => String(message.content)).join("\n--\n"));
      return (invoke as (...args: unknown[]) => unknown)(messages, ...rest);
    }) as typeof model.invoke;
    const reranker = modelRerankerOf(
      "docs-reranker",
      binding,
      undefined,
      undefined,
      "Prefer recent.",
    );

    await reranker.rerank("q", candidates, options);

    expect(seen[0]).toContain("You rerank search results for a query.");
    expect(seen[0]).toContain("\n\nPrefer recent.\n--\n");
  });
});
