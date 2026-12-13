/**
 * #1519 AC3: `Embeddings` in tests — `mockEmbeddings` gives `$0` deterministic vectors to a `@Rag` under
 * `testUnit` (no provider, no network), a model with no mock fails the call, a unit runner without one says
 * how to give one; a cassette records an embeddings batch once and replays it with no network; and inside a
 * `@Rag`'s pipeline the source's embeddings spend is charged once, by the pipeline.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Rag, RagScope, RagSource, type RagRetrieval } from "../../../src/rag/index.js";
import { Embeddings, LiveEmbeddings } from "../../../src/components/embeddings.js";
import { withEmbeddingSpend } from "../../../src/components/rag-retrieval.js";
import {
  deterministicHashVector,
  mockEmbeddings,
  MockEmbeddings,
  testUnit,
  TestSetupError,
} from "../../../src/testing/index.js";
import { Cassette } from "../../../src/testing/vcr-cassette.js";
import { cassetteHashesOf } from "../../../src/testing/vcr-hashes.js";
import { vcrGateway } from "../../../src/testing/vcr.js";
import { usd } from "../../../src/units/index.js";
import {
  OpenAiEmbeddingsProvider,
  gatewayOver,
  inStepFrame,
  openAiAnswer,
  present,
  scripted,
  serviceOver,
} from "./embeddings.fixture.js";

const cosine = (a: Float32Array, b: Float32Array): number =>
  a.reduce((sum, value, at) => sum + value * (b[at] ?? 0), 0);

const DOCUMENTS = ["remote engineer", "office manager", "remote lead"];

/** A knowledge base that ranks its documents by the cosine of their vectors with the query's. */
@Rag({
  name: "vector-rag",
  description: "Ranks by vectors",
  scope: RagScope.Shared,
  topK: 2,
  embeddingModel: "text-embedding-3-small",
  dimensions: 8,
  deps: [Embeddings],
})
class VectorRag extends RagSource {
  constructor(private readonly embeddings: Embeddings) {
    super();
  }

  protected override async retrieve(
    _query: string,
    options: { topK: number; queryVector?: Float32Array },
  ): Promise<RagRetrieval> {
    const model = "text-embedding-3-small";
    const docs = await this.embeddings.embedDocuments(model, DOCUMENTS, { dimensions: 8 });
    // #1551: the pipeline embedded the query once, with the @Rag's model and dimensions
    const asked = present(options.queryVector);
    const ranked = DOCUMENTS.map((text, at) => ({
      text,
      score: cosine(present(docs.vectors[at]), asked),
    })).sort((a, b) => b.score - a.score);
    return {
      results: ranked.slice(0, options.topK).map(({ text }, at) => ({
        source: `vector-rag#${String(at)}`,
        text,
      })),
    };
  }
}

describe("#1519 AC3: mocks and VCR-replays embeddings at $0", () => {
  it("testUnit runs a @Rag on mockEmbeddings: deterministic vectors, nothing spent, the calls listed", async () => {
    const mock = mockEmbeddings("text-embedding-3-small", deterministicHashVector(8));
    const search = testUnit(VectorRag, { services: [mock] });

    const { output, spend } = await search("remote engineer");

    // the query's own vector is the document's (cosine 1): it comes first
    expect(output[0]?.text).toBe("remote engineer");
    expect([spend.totalUsd, spend.calls]).toStrictEqual([0, 0]);
    const calls = (mock.useValue as MockEmbeddings).calls;
    // the query embedded once by the pipeline (#1551), the documents by the source
    expect(calls.map((call) => [call.taskType, call.texts.length, call.dimensions])).toStrictEqual([
      ["query", 1, 8],
      ["document", 3, 8],
    ]);
  });

  it("deterministicHashVector: unit vectors, equal for equal texts, of the length asked", () => {
    const make = deterministicHashVector(20);
    const call = { model: "m" };
    const a = Float32Array.from(make("a", call));
    expect(a).toHaveLength(20);
    expect(cosine(a, Float32Array.from(make("a", call)))).toBeCloseTo(1, 6);
    expect(cosine(a, Float32Array.from(make("b", call)))).toBeLessThan(0.9);
    expect(() => deterministicHashVector(0)).toThrow(TestSetupError);
  });

  it("a model with no mock fails the call; a vector of another length than asked is refused; several models at once", async () => {
    const mock = new MockEmbeddings(new Map([["a", () => [1, 0]]]));
    await expect(mock.embed("b", ["x"])).rejects.toBeInstanceOf(TestSetupError);
    await expect(mock.embed("a", ["x"], { dimensions: 3 })).rejects.toThrow(/2 dimensions/);
    const both = mockEmbeddings({ a: () => [1], b: () => [2] }).useValue as MockEmbeddings;
    const vectors = await both.embed("b", ["x"]);
    expect(vectors).toMatchObject({ tokens: 0, costUsd: 0, usage: [] });
    expect([...present(vectors.vectors[0])]).toStrictEqual([2]);
    expect(() => mockEmbeddings({})).toThrow(TestSetupError);
  });

  it("a unit runner without a mock says how to give one", async () => {
    await expect(testUnit(VectorRag)("remote")).rejects.toThrow(/mockEmbeddings/);
  });

  it("in a @Rag's pipeline its embeddings spend is charged once: by the pipeline, never by the step too", async () => {
    const stub = scripted([openAiAnswer([[1, 0]], 3)]);
    const embeddings = new LiveEmbeddings(
      "vector-rag",
      serviceOver([OpenAiEmbeddingsProvider], stub.fetch),
    );
    const read = withEmbeddingSpend(async () => {
      const spent = await embeddings.embed("text-embedding-3-small", ["q"]);
      // a source that also hands the records on: still one charge
      return { results: [], usage: spent.usage, costUsd: usd(0) } as RagRetrieval;
    });

    const run = await inStepFrame(() =>
      read("q", { topK: 1, signal: new AbortController().signal }),
    );

    expect(run.usage).toStrictEqual([]);
    const usage = (run.value as { usage?: readonly { inputTokens: number }[] }).usage ?? [];
    expect(usage.map((record) => record.inputTokens)).toStrictEqual([3]);
  });

  it("a retrieval that fails after it embedded reports what it spent to the step before failing", async () => {
    const stub = scripted([openAiAnswer([[1]], 4)]);
    const embeddings = new LiveEmbeddings(
      "vector-rag",
      serviceOver([OpenAiEmbeddingsProvider], stub.fetch),
    );
    const read = withEmbeddingSpend(async () => {
      await embeddings.embed("text-embedding-3-small", ["q"]);
      throw new Error("the index is gone");
    });
    const usage: { inputTokens: number }[] = [];
    const failure = await inStepFrame(
      () => read("q", { topK: 1, signal: new AbortController().signal }),
      {
        report: (record) => usage.push(record),
      },
    ).catch((error: unknown) => error);

    expect(String(failure)).toContain("the index is gone");
    expect(usage.map((record) => record.inputTokens)).toStrictEqual([4]);
  });

  const dir = mkdtempSync(join(tmpdir(), "agboss-embeddings-vcr-"));
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("a cassette records an embeddings batch once and replays it with no network", async () => {
    const file = join(dir, "embeddings.cassette.json");
    const hashes = cassetteHashesOf([]);
    const stub = scripted([openAiAnswer([[0.25, 0.75]], 5)]);
    const real = gatewayOver([OpenAiEmbeddingsProvider], stub.fetch);
    const spec = {
      caller: "embeddings:vector-rag",
      model: "text-embedding-3-small",
      modelProvider: "openai-embeddings-provider",
      texts: ["remote"],
    };
    const recorded = await present(vcrGateway(Cassette.recording(file, hashes), () => real).embed)(
      spec,
    );

    let built = 0;
    const replay = vcrGateway(
      Cassette.replaying(file, hashes, (failure) => failure),
      () => {
        built += 1;
        return real;
      },
    );
    const replayed = await present(replay.embed)(spec);

    expect(stub.seen).toHaveLength(1);
    expect(built).toBe(0);
    expect([...present(replayed.vectors[0])]).toStrictEqual([...present(recorded.vectors[0])]);
    expect(replayed.usage).toStrictEqual(recorded.usage);
    await expect(present(replay.embed)({ ...spec, texts: ["other"] })).rejects.toThrow(
      /no recording/,
    );
  });
});
