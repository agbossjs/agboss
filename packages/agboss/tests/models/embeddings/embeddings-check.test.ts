/**
 * #1519 AC1: `@Rag({ embeddingModel, dimensions })` at assembly — the embedding model resolves to the one
 * `ModelKind.Embeddings` provider of the application that serves it (a profile swaps cloud for local with no
 * code change), a named one must be an embeddings provider that serves it, and `dimensions` is a whole number
 * from 1. An embeddings provider needs no `maxStreamDuration` and no `maxTokens`; it has no fallback.
 */
import { describe, expect, it } from "vitest";
import { Agent, Workflow, inline, Ttl, type Class } from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { Rag, RagScope, RagSource, type RagRetrieval } from "../../../src/rag/index.js";
import { workflowOf } from "../../../src/testing/workflow-of.js";
import { describeWorkflow } from "../../../src/describe/describe-workflow.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { ModelProvider } from "../../../src/models/index.js";
import { OpenAiCompatibleEmbeddingsDriver } from "../../../src/models/embeddings/embeddings-drivers.js";
import { providerRuleViolations } from "../../../src/models/provider-mode-rules.js";
import { modelSlotsOf } from "../../../src/manifest/manifest-profile.js";
import { callBoundOf } from "../../../src/models/call-bound.js";
import { directoryOf } from "../../../src/models/workflow-models.js";
import { workflowModelUsesOf } from "../../../src/models/resolution.js";
import { seconds, days } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { starOf } from "../../fixtures/test-flow/star.js";
import { testDefaults } from "../../helpers.js";
import {
  ENV,
  FromResponseProvider,
  GeminiEmbeddingsProvider,
  OllamaEmbeddingsProvider,
  OpenAiEmbeddingsProvider,
  PartialTableProvider,
  present,
} from "./embeddings.fixture.js";
import { checkModelUses } from "../../../src/models/check.js";
import { ModelKind } from "../../../src/models/model-kind.js";
import type { ModelUse } from "../../../src/models/uses.js";

class Empty extends RagSource {
  protected override retrieve(): RagRetrieval {
    return { results: [] };
  }
}

interface Setup {
  readonly providers: readonly Class[];
  readonly embeddingModel?: string;
  readonly dimensions?: number;
  readonly embeddingProvider?: Class;
}

let serial = 0;
/** The applications made: each lists its workflow, which assembly finds through it. */
const applications: Class[] = [];

/** An application of one workflow whose agent reads a `@Rag` with the given embedding settings. */
function applicationReading(setup: Setup): Class {
  serial += 1;
  const n = String(serial);
  @Rag({
    name: `docs-rag-${n}`,
    description: "Docs",
    scope: RagScope.Tenant,
    topK: 3,
    ...(setup.embeddingModel === undefined ? {} : { embeddingModel: setup.embeddingModel }),
    ...(setup.dimensions === undefined ? {} : { dimensions: setup.dimensions }),
    ...(setup.embeddingProvider === undefined
      ? {}
      : { embeddingProvider: setup.embeddingProvider }),
  })
  class DocsRag extends Empty {}
  @Agent({
    name: `reader-${n}-agent`,
    description: "Reads",
    prompt: inline("Read."),
    model: "local/llama",
    rag: [DocsRag],
  })
  class ReaderAgent {}
  @Workflow({
    name: `reader-${n}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    defaults: testDefaults,
    flow: starOf(ReaderAgent),
  })
  class ReaderWorkflow {}
  @Application({
    name: `reader-${n}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [ReaderWorkflow],
    providers: [TestModelProvider, ...setup.providers],
    budgets: TEST_BUDGETS,
  })
  class ReaderApplication {}
  applications.push(ReaderApplication);
  return ReaderWorkflow;
}

const codesOf = async (workflow: Class): Promise<readonly string[]> => {
  const failed = await workflowOf(workflow).catch((e: unknown) => e);
  const violations = (failed as { violations?: readonly { code: string }[] }).violations ?? [];
  return violations.map((v) => v.code);
};

describe("#1519 AC1: resolves providers by profile, exempts maxStreamDuration & rejects unserved model", () => {
  it("the one embeddings provider that serves the model is its provider: cloud or local, the @Rag is the same", async () => {
    const cloud = await workflowOf(
      applicationReading({
        providers: [OpenAiEmbeddingsProvider],
        embeddingModel: "nomic-embed-text",
      }),
    );
    const local = await workflowOf(
      applicationReading({
        providers: [OllamaEmbeddingsProvider],
        embeddingModel: "nomic-embed-text",
      }),
    );
    const providerOf = (bundle: typeof cloud) =>
      workflowModelUsesOf(bundle)
        .filter((use) => use.key.startsWith("ragEmbeddings."))
        .map((use) => {
          const resolved = directoryOf(bundle.modelProviders).resolve(use);
          return resolved.kind === "resolved"
            ? resolved.provider.options.name
            : resolved.problem.code;
        });

    expect(providerOf(cloud)).toStrictEqual(["openai-embeddings-provider"]);
    expect(providerOf(local)).toStrictEqual(["ollama-embeddings-provider"]);
  });

  it("no embeddings provider, or one whose knownModels leave the model out: [model.unserved-embedding-model]", async () => {
    expect(await codesOf(applicationReading({ providers: [], embeddingModel: "m" }))).toStrictEqual(
      ["model.unserved-embedding-model"],
    );
    expect(
      await codesOf(
        applicationReading({ providers: [OllamaEmbeddingsProvider], embeddingModel: "other" }),
      ),
    ).toStrictEqual(["model.unserved-embedding-model"]);
  });

  it("two embeddings providers that serve it and none named: [model.unserved-embedding-model]; naming one resolves it", async () => {
    const both = [OpenAiEmbeddingsProvider, GeminiEmbeddingsProvider];
    expect(
      await codesOf(
        applicationReading({ providers: both, embeddingModel: "text-embedding-3-small" }),
      ),
    ).toStrictEqual(["model.unserved-embedding-model"]);
    const named = await workflowOf(
      applicationReading({
        providers: both,
        embeddingModel: "text-embedding-3-small",
        embeddingProvider: OpenAiEmbeddingsProvider,
      }),
    );
    expect(named.embeddings).toStrictEqual([
      expect.objectContaining({
        model: "text-embedding-3-small",
        modelProvider: "openai-embeddings-provider",
      }),
    ]);
  });

  it("a chat provider named for embeddings: [model.incompatible-provider]", async () => {
    expect(
      await codesOf(
        applicationReading({
          providers: [],
          embeddingModel: "m",
          embeddingProvider: TestModelProvider,
        }),
      ),
    ).toStrictEqual(["model.incompatible-provider"]);
  });

  it.each([0, -3, 1.5, Number.NaN])(
    "dimensions %s is [rag.invalid-dimensions]",
    async (dimensions) => {
      expect(
        await codesOf(
          applicationReading({
            providers: [OpenAiEmbeddingsProvider],
            embeddingModel: "m",
            dimensions,
          }),
        ),
      ).toContain("rag.invalid-dimensions");
    },
  );

  it("dimensions with no embeddingModel, and an embeddingModel that is no name: [rag.invalid-dimensions]", async () => {
    expect(await codesOf(applicationReading({ providers: [], dimensions: 8 }))).toStrictEqual([
      "rag.invalid-dimensions",
    ]);
    expect(await codesOf(applicationReading({ providers: [], embeddingModel: " " }))).toContain(
      "rag.invalid-dimensions",
    );
  });

  it("describe, the manifest's slot and the call bound carry the embedding model", async () => {
    const bundle = await workflowOf(
      applicationReading({
        providers: [OpenAiEmbeddingsProvider],
        embeddingModel: "text-embedding-3-small",
        dimensions: 512,
      }),
    );
    const name = bundle.config.name;

    expect(describeWorkflow(bundle)).toContainEqual(
      expect.stringMatching(
        /rag: docs-rag-\d+ \(k 3, tenant, embeds with text-embedding-3-small \(512 dimensions\), retrieves dense\)$/,
      ),
    );
    const slots = new Map(modelSlotsOf(bundle));
    const [rag] = present(bundle.embeddings);
    expect(slots.get(`${name}/embeddings:${present(rag).name}`)).toStrictEqual({
      model: "text-embedding-3-small",
      modelProvider: "openai-embeddings-provider",
      parameters: { dimensions: 512 },
    });
    const use = present(
      workflowModelUsesOf(bundle).find((one) => one.key.startsWith("ragEmbeddings.")),
    );
    expect(callBoundOf(use, directoryOf(bundle.modelProviders))).toMatchObject({
      time: seconds(30),
      tokens: 0,
    });
  });

  it("an embeddings provider needs no maxStreamDuration; a fallback on one is refused", () => {
    expect(providerRuleViolations("app", [OpenAiEmbeddingsProvider])).toStrictEqual([]);
    @ModelProvider({
      name: "falling-embeddings-provider",
      description: "Falls back",
      driver: OpenAiCompatibleEmbeddingsDriver({ baseUrl: "https://x.test/v1" }),
      timeout: seconds(30),
      fallback: OllamaEmbeddingsProvider,
    })
    class FallingProvider {}

    expect(providerRuleViolations("app", [FallingProvider]).map((v) => v.code)).toStrictEqual([
      "model.incompatible-fallback-provider",
    ]);
  });
});

describe("#1519: an embedding model's use at start and in `agboss gate check --models`", () => {
  const use = (key: string, model: string, modelProvider?: string): ModelUse => ({
    key: `ragEmbeddings.${key}`,
    model,
    purpose: ModelKind.Embeddings,
    ...(modelProvider === undefined ? {} : { modelProvider }),
  });
  const check = (uses: readonly ModelUse[], providers: readonly Class[]) =>
    checkModelUses(uses, directoryOf(providers as never), { env: ENV });

  it("a served and priced model has no problem; an unpriced provider needs no price", async () => {
    expect(
      await check([use("docs", "text-embedding-3-small")], [OpenAiEmbeddingsProvider]),
    ).toEqual([]);
    expect(await check([use("docs", "nomic-embed-text")], [OllamaEmbeddingsProvider])).toEqual([]);
  });

  it("a model its table does not price, or a provider priced from its answers: model.no-price", async () => {
    const problems = await check(
      [
        use("a", "text-embedding-3-small", "unpriced-table-provider"),
        use("b", "m", "from-response-embeddings-provider"),
      ],
      [PartialTableProvider, FromResponseProvider],
    );
    expect(problems.map((problem) => [problem.code, problem.key])).toStrictEqual([
      ["model.no-price", "ragEmbeddings.a"],
      ["model.no-price", "ragEmbeddings.b"],
    ]);
    expect(problems[1]?.supported).toContain("from its answers, which carry no cost");
  });

  it("a model the driver's knownModels leave out, named: model.unserved-embedding-model", async () => {
    const problems = await check(
      [use("docs", "other", "ollama-embeddings-provider")],
      [OllamaEmbeddingsProvider],
    );
    expect(problems.map((problem) => problem.code)).toStrictEqual([
      "model.unserved-embedding-model",
    ]);
  });
});
