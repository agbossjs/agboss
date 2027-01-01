/** #996: `testUnit(Rag, { documents })` — inline fixtures, `evaluateRetrieval`, `toMatchRetrieval`. */
import { describe, expect, it } from "vitest";
import { Rag } from "../../../src/components/decorators.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { RagSource } from "../../../src/rag/rag-source.js";
import { RagScope, type RagRetrieval } from "../../../src/rag/types.js";
import {
  evaluateRetrieval,
  TestSetupError,
  testUnit,
  type RetrievalExpectation,
} from "../../../src/testing/index.js";

@Rag({ name: "help", description: "Help center", scope: RagScope.Shared, topK: 3 })
class HelpRag extends RagSource {
  protected override retrieve(): Promise<RagRetrieval> {
    throw new Error("the source's own retrieve must not be reached");
  }
}

@Rag({ name: "notes", description: "Tenant notes", scope: RagScope.Tenant, topK: 5 })
class NotesRag extends RagSource {
  protected override retrieve(): Promise<RagRetrieval> {
    throw new Error("the source's own retrieve must not be reached");
  }
}

@Rag({ name: "mine", description: "Owner notes", scope: RagScope.Owner, topK: 5 })
class MineRag extends RagSource {
  protected override retrieve(): Promise<RagRetrieval> {
    throw new Error("the source's own retrieve must not be reached");
  }
}

const documents = [
  {
    id: "refund",
    source: "faq/refund.md",
    title: "Refunds",
    text: "Refund within 30 days of purchase",
  },
  { id: "shipping", source: "faq/shipping.md", text: "Shipping takes five days" },
  {
    id: "acme-refund",
    source: "acme.md",
    tenantId: "acme",
    text: "Acme refund policy is sixty days",
  },
  {
    id: "acme-u1",
    source: "u1.md",
    tenantId: "acme",
    scopeId: "u1",
    text: "Owner one refund note",
  },
];

describe("testUnit(Rag, { documents })", () => {
  it("answers a shared knowledge base from the documents with no tenant or owner", async () => {
    const search = testUnit(HelpRag, { documents });

    const { output } = await search("refund");

    expect(output).toHaveLength(1);
    expect(output[0]).toMatchObject({ id: "refund", source: "faq/refund.md", title: "Refunds" });
    expect(output[0]?.score).toBeGreaterThan(0);
  });

  it("a tenant scope reads its tenant's documents only", async () => {
    const search = testUnit(NotesRag, { documents });

    const { output } = await search("refund", { tenant: { tenantId: "acme" } });

    expect(output.map(({ id }) => id)).toEqual(["acme-refund"]);
    // the default tenant has none: an empty index, as in production
    await expect(search("refund")).rejects.toBeInstanceOf(StepError.RagIndexEmpty);
  });

  it("an owner scope reads its owner's documents of the tenant", async () => {
    const search = testUnit(MineRag, { documents });

    const { output } = await search("refund", { tenant: { tenantId: "acme" }, ownerId: "u1" });

    expect(output.map(({ id }) => id)).toEqual(["acme-u1"]);
  });

  it("topK limits the passages", async () => {
    const many = Array.from({ length: 4 }, (_, i) => ({
      id: `d${String(i)}`,
      source: `d${String(i)}.md`,
      text: `shared word ${String(i)}`,
    }));
    const search = testUnit(HelpRag, { documents: many });

    expect((await search("word", { topK: 2 })).output).toHaveLength(2);
  });
});

describe("evaluateRetrieval", () => {
  const results = [
    { id: "a", source: "s1", text: "x" },
    { id: "b", source: "s2", text: "y" },
    { id: "c", source: "s3", text: "z" },
  ];

  it("requires every requiredDocIds without minRecallAtK", () => {
    expect(evaluateRetrieval(results, { requiredDocIds: ["a", "b"] }).pass).toBe(true);
    const found = evaluateRetrieval(results, { requiredDocIds: ["a", "q"] });
    expect(found).toMatchObject({ pass: false, recall: 0.5, missingDocIds: ["q"] });
  });

  it("minRecallAtK relaxes the share", () => {
    expect(evaluateRetrieval(results, { requiredDocIds: ["a", "q"], minRecallAtK: 0.5 }).pass).toBe(
      true,
    );
    expect(
      evaluateRetrieval(results, { requiredDocIds: ["a", "q", "r"], minRecallAtK: 0.5 }).pass,
    ).toBe(false);
  });

  it("k cuts the results: a document below it is not found", () => {
    expect(evaluateRetrieval(results, { requiredDocIds: ["c"], k: 2 })).toMatchObject({
      pass: false,
      considered: 2,
    });
    expect(evaluateRetrieval(results, { requiredDocIds: ["c"] }).pass).toBe(true);
  });

  it("forbiddenDocIds is strict, and counted within k", () => {
    expect(evaluateRetrieval(results, { forbiddenDocIds: ["b"] })).toMatchObject({
      pass: false,
      forbiddenFound: ["b"],
    });
    expect(evaluateRetrieval(results, { forbiddenDocIds: ["c"], k: 2 }).pass).toBe(true);
  });

  it("requiredSources: all of them present", () => {
    expect(evaluateRetrieval(results, { requiredSources: ["s1", "s3"] }).pass).toBe(true);
    expect(evaluateRetrieval(results, { requiredSources: ["s1", "nope"] })).toMatchObject({
      pass: false,
      missingSources: ["nope"],
    });
  });

  it("an empty expectation on no results passes", () => {
    expect(evaluateRetrieval([], {})).toMatchObject({ pass: true, considered: 0 });
  });

  it.each<RetrievalExpectation>([
    { minRecallAtK: 0.5 },
    { requiredDocIds: [], minRecallAtK: 0.5 },
    { requiredDocIds: ["a"], minRecallAtK: 0 },
    { requiredDocIds: ["a"], minRecallAtK: 1.1 },
    { k: 0 },
    { k: 1.5 },
  ])("a malformed expectation %j fails closed", (expected) => {
    expect(() => evaluateRetrieval(results, expected)).toThrow(TestSetupError);
  });
});

describe("toMatchRetrieval", () => {
  it("takes a run of testUnit(Rag) and the plain results", async () => {
    const run = await testUnit(HelpRag, { documents })("refund");

    expect(run).toMatchRetrieval({ requiredDocIds: ["refund"], forbiddenDocIds: ["shipping"] });
    expect(run.output).toMatchRetrieval({ requiredSources: ["faq/refund.md"] });
    expect(run).not.toMatchRetrieval({ requiredDocIds: ["shipping"] });
  });

  it("says what is missing", async () => {
    const run = await testUnit(HelpRag, { documents })("refund");

    expect(() => expect(run).toMatchRetrieval({ requiredDocIds: ["shipping"] })).toThrow(
      "missing ids shipping",
    );
  });

  it("anything else is no retrieval", () => {
    expect(() => expect("text").toMatchRetrieval({})).toThrow("expected a retrieval");
  });
});
