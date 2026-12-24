/**
 * #1461 — what a profile resolves to, slot by slot: which model and which prompt each component of a workflow
 * reads, what is a generation parameter and what is the model's own account, what the runtime digest holds.
 */
import { describe, expect, it } from "vitest";
import type { AssembledApplication } from "../../src/application/assemble.js";
import { describedApplicationOf } from "../../src/describe/application.js";
import {
  canonicalProfileKeyOf,
  operationalOf,
  profileKeyOf,
  promptSlotsOf,
  providersOf,
  runtimeConfigHashOf,
} from "../../src/manifest/manifest-profile.js";
import {
  manifestModelsOf,
  modelOf,
  modelSlotsOf,
  snapshotKindOf,
} from "../../src/manifest/model-slots.js";
import { SnapshotKind } from "../../src/manifest/manifest-types.js";
import { plainDataOf } from "../../src/manifest/plain-data.js";
import {
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  OpenAiCompatibleEmbeddingsDriver,
  PromptCaching,
  Reasoning,
  ReasoningEffort,
} from "../../src/models/index.js";
import { BedrockDriver } from "../../src/models/bedrock/bedrock-drivers.js";
import { AzureOpenAIDriver } from "../../src/models/azure/azure-drivers.js";
import { AzureAuth } from "../../src/cloud/auth-descriptors.js";
import { secret } from "../../src/environments/secret.js";
import { modelProviderOf } from "../../src/models/model-provider.decorator.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { canonicalDigest, sha256Hex, withoutKey } from "../../src/trust/canonical.js";
import { modelIdentityDigest } from "../../src/trust/digests.js";
import { minutes, seconds } from "../../src/units/index.js";
import type { AssembledWorkflow } from "../../src/workflow.js";
import { assembledHelp } from "./fixture.js";
import { asFixture } from "../helpers/as-fixture.js";
import { Tool } from "../../src/index.js";
import { Text, jsonSchemaOf } from "../../src/dto/index.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import type { Class } from "../../src/components/injection.js";

describe("the keys of a profile selection", () => {
  it("joins the names with a comma, whichever way the selection joins them", () => {
    expect(canonicalProfileKeyOf("prod+economy")).toBe("prod,economy");
    expect(canonicalProfileKeyOf("prod,economy")).toBe("prod,economy");
    expect(profileKeyOf({ profileSelection: "a,b,c" })).toBe("a,b,c");
    expect(profileKeyOf({ profileSelection: undefined })).toBe("dev");
  });
});

describe("how firmly a model is named", () => {
  it("pins a snapshot, a dated or numbered name and a digest, and leaves the rest an alias", () => {
    expect(snapshotKindOf("m", "snap")).toBe(SnapshotKind.Pinned);
    for (const name of ["m-2025-01-31", "m-20250131", "m-001", "m@sha256:ab12"])
      expect(snapshotKindOf(name, undefined), name).toBe(SnapshotKind.Pinned);
    for (const name of ["m", "gpt-4", "m-12", "m-abc", "m-2025-01-31-beta", "m-0011x", "m-1234"])
      expect(snapshotKindOf(name, undefined), name).toBe(SnapshotKind.UnversionedAlias);
  });
});

describe("a model's identity", () => {
  it("names the provider, `default` when none, and a snapshot only when there is one", () => {
    const bare = modelOf({ model: "m", parameters: {} });
    expect(bare.provider).toBe("default");
    expect("modelSnapshot" in bare).toBe(false);
    expect(bare.fallbackChain).toEqual([]);
    expect(bare.generationParameters).toEqual({});
    expect(bare.modelIdentityDigest).toBe(
      modelIdentityDigest({ provider: "default", model: "m", generationParameters: {} }),
    );

    const full = modelOf({
      model: "m-2025-01-31",
      modelProvider: "prov",
      modelSnapshot: "snap",
      parameters: { temperature: 0.5, nested: { b: 1, a: undefined } },
    });
    expect(full.provider).toBe("prov");
    expect(full.modelSnapshot).toBe("snap");
    expect(full.snapshotKind).toBe(SnapshotKind.Pinned);
    expect(full.generationParameters).toEqual({ temperature: 0.5, nested: { b: 1 } });
    expect(full.modelIdentityDigest).toBe(
      modelIdentityDigest({
        provider: "prov",
        model: "m-2025-01-31",
        modelSnapshot: "snap",
        generationParameters: { temperature: 0.5, nested: { b: 1 } },
      }),
    );
    expect(full.modelIdentityDigest).not.toBe(
      modelOf({
        model: "m-2025-01-31",
        modelProvider: "prov",
        parameters: full.generationParameters,
      }).modelIdentityDigest,
    );
  });
});

describe("a model's fallback chain", () => {
  const common = {
    timeout: seconds(5),
    maxStreamDuration: minutes(5),
    driver: OpenAiCompatibleDriver({ baseUrl: "http://x.test/v1" }),
  };
  @ModelProvider({ ...common, name: "last", models: { default: "last/fast" } })
  class Last {}
  @ModelProvider({
    ...common,
    name: "second",
    models: { default: "second/m-2025-01-31" },
    fallback: Last,
  })
  class Second {}
  @ModelProvider({ ...common, name: "first", models: { default: "first/m" }, fallback: Second })
  class First {}
  const CHAIN = [
    { provider: "second", model: "second/m-2025-01-31", snapshotKind: SnapshotKind.Pinned },
    { provider: "last", model: "last/fast", snapshotKind: SnapshotKind.UnversionedAlias },
  ];
  const workflow = (modelProviders: readonly Class[]): AssembledWorkflow =>
    asFixture<AssembledWorkflow>({
      ...fakeWorkflow({ agents: { a: { model: "first/m", modelProvider: "first" } } }),
      routers: [{ name: "r", model: "second/m-2025-01-31", modelProvider: "second" }],
      modelProviders,
    });
  const modelsOf = (modelProviders: readonly Class[]) =>
    manifestModelsOf({ workflows: [workflow(modelProviders)] });

  it("is sealed hop by hop, in order, each with its provider, the model it is asked for and how firmly it is named", () => {
    const models = modelsOf([First, Second, Last]);
    expect(models["w/agent:a"]?.fallbackChain).toEqual(CHAIN);
    expect(models["w/router:r"]?.fallbackChain).toEqual(CHAIN.slice(1));
  });

  it("is empty for a use whose provider names no fallback, or is not one of the workflow's", () => {
    expect(modelsOf([Last])["w/agent:a"]?.fallbackChain).toEqual([]);
  });

  it("is part of the model's identity: another hop, another order or none is another digest", () => {
    const use = { model: "m", modelProvider: "p", parameters: {} };
    const digestOf = (chain: Parameters<typeof modelOf>[1]) =>
      modelOf(use, chain).modelIdentityDigest;
    const [second, last] = CHAIN as [(typeof CHAIN)[0], (typeof CHAIN)[0]];
    expect(digestOf(CHAIN)).toBe(
      modelIdentityDigest({
        provider: "p",
        model: "m",
        generationParameters: {},
        fallbackChain: [
          { provider: "second", model: "second/m-2025-01-31" },
          { provider: "last", model: "last/fast" },
        ],
      }),
    );
    expect(
      new Set([digestOf([]), digestOf([second]), digestOf(CHAIN), digestOf([last, second])]).size,
    ).toBe(4);
  });

  it("is never sealed for an embedding model: no other model's vectors stand in for its own", () => {
    @ModelProvider({
      name: "vectors",
      driver: OpenAiCompatibleEmbeddingsDriver({ baseUrl: "http://x.test/v1" }),
      timeout: seconds(5),
      fallback: Last,
    })
    class Vectors {}
    const models = manifestModelsOf({
      workflows: [
        asFixture<AssembledWorkflow>({
          ...fakeWorkflow(),
          modelProviders: [Vectors],
          embeddings: [{ name: "kb", model: "embed", modelProvider: "vectors" }],
        }),
      ],
    });
    expect(models["w/embeddings:kb"]).toMatchObject({ provider: "vectors", fallbackChain: [] });
  });
});

/** A workflow as far as the slots read it. */
const fakeWorkflow = (extra: object = {}): AssembledWorkflow =>
  asFixture<AssembledWorkflow>({
    config: {
      name: "w",
      defaults: { models: { temperature: 0.2, maxTokens: 100 }, tools: { maxToolCalls: 3 } },
      agents: {},
      ...extra,
    },
    routers: [],
    prompts: {},
    graph: { nodes: new Map() },
    modelProviders: [],
    ...{},
  });

describe("the model slots of a workflow", () => {
  it("lists agents, judges, memories that name a model, routers, arbiters and rerankers, each under its key", () => {
    const workflow = asFixture<AssembledWorkflow>({
      ...fakeWorkflow({
        agents: {
          a: {
            model: "m-1",
            modelProvider: "prov",
            modelSnapshot: "snap",
            temperature: 0.5,
            price: { input: 1 },
            unpriced: false,
          },
        },
        judges: { j: { model: "jm" } },
        memories: { kept: { model: { model: "mm" } }, bare: {} },
      }),
      routers: [{ name: "r", model: "rm", modelProvider: "rp" }],
      arbiters: [{ name: "ar", model: "am" }],
      rerankers: [{ name: "rr", model: "rrm", modelProvider: "rrp" }],
    });
    const slots = modelSlotsOf(workflow);
    expect(slots.map(([key]) => key)).toEqual([
      "w/agent:a",
      "w/judge:j",
      "w/memory:kept",
      "w/router:r",
      "w/arbiter:ar",
      "w/reranker:rr",
    ]);
    const use = Object.fromEntries(slots);
    expect(use["w/agent:a"]).toStrictEqual({
      model: "m-1",
      modelProvider: "prov",
      modelSnapshot: "snap",
      parameters: { temperature: 0.5, maxTokens: 100 },
    });
    expect(use["w/judge:j"]?.model).toBe("jm");
    expect(use["w/memory:kept"]?.model).toBe("mm");
    expect(use["w/router:r"]).toStrictEqual({
      model: "rm",
      modelProvider: "rp",
      modelSnapshot: undefined,
      parameters: { temperature: 0.2, maxTokens: 100 },
    });
    expect(use["w/arbiter:ar"]?.model).toBe("am");
    expect(use["w/reranker:rr"]?.modelProvider).toBe("rrp");
  });

  it("holds nothing of a workflow that has no judges, memories, arbiters or rerankers", () => {
    expect(modelSlotsOf(fakeWorkflow())).toEqual([]);
  });

  it("leaves the model's own account out of the generation parameters, and keeps the rest", () => {
    const [[, use]] = asFixture<[[string, { parameters: object }]]>(
      modelSlotsOf(
        fakeWorkflow({
          agents: { a: { model: "m", modelProvider: "p", price: { in: 1 }, unpriced: true } },
        }),
      ),
    );
    expect(use.parameters).toStrictEqual({ temperature: 0.2, maxTokens: 100 });
  });
});

describe("the prompt slots of a workflow", () => {
  it("digests the text of each agent's prompt, and the empty text for one that is not text", () => {
    const workflow = asFixture<AssembledWorkflow>({
      ...fakeWorkflow(),
      prompts: { a: "Help.", b: { not: "text" } },
    });
    expect(promptSlotsOf(workflow)).toStrictEqual([
      ["w/agent:a", { renderedPromptDigest: sha256Hex("Help.") }],
      ["w/agent:b", { renderedPromptDigest: sha256Hex("") }],
    ]);
  });

  it("digests a router's instructions with each route's option and condition, and an arbiter's prompt", () => {
    const workflow = asFixture<AssembledWorkflow>({
      ...fakeWorkflow(),
      routers: [
        {
          name: "r",
          instructions: "Pick.",
          routes: [
            { option: "o1", condition: "when one" },
            { option: "o2", condition: undefined },
          ],
        },
      ],
      arbiters: [{ name: "ar", prompt: "Count it." }],
    });
    expect(promptSlotsOf(workflow)).toStrictEqual([
      [
        "w/router:r",
        {
          renderedPromptDigest: canonicalDigest({
            instructions: "Pick.",
            routes: [
              { option: "o1", condition: "when one" },
              { option: "o2", condition: "" },
            ],
          }),
        },
      ],
      ["w/arbiter:ar", { renderedPromptDigest: sha256Hex("Count it.") }],
    ]);
  });

  it("has no slot for a workflow with no prompt, router or arbiter", () => {
    expect(promptSlotsOf(fakeWorkflow())).toEqual([]);
  });
});

describe("what configHash leaves out, as data", () => {
  it("is the workflow's name, its limits less what the graph derives, its tool defaults and each agent's own limits", async () => {
    const [workflow] = (await assembledHelp()).workflows;
    const real = operationalOf(asFixture<AssembledWorkflow>(workflow)) as {
      name: string;
      limits: Record<string, unknown>;
      tools: unknown;
      agents: Record<string, unknown>;
    };
    expect(real.name).toBe("help-workflow");
    expect(Object.keys(real.limits)).toEqual(
      expect.arrayContaining(["maxSteps", "maxVisits", "maxConcurrency"]),
    );
    for (const derived of ["worstCases", "bounds", "steps"])
      expect(derived in real.limits).toBe(false);
    expect(real.tools).toBeNull();
    expect(real.agents).toStrictEqual({
      "support-agent": { maxToolCalls: null, maxRetries: null },
    });

    const tuned = asFixture<AssembledWorkflow>({
      ...workflow,
      config: {
        ...workflow?.config,
        defaults: { ...workflow?.config.defaults, tools: { maxToolCalls: 3 } },
        agents: { a: { maxToolCalls: 2, maxRetries: 1 }, b: { maxToolCalls: 0, maxRetries: 0 } },
      },
    });
    const own = operationalOf(tuned) as { tools: unknown; agents: unknown };
    expect(own.tools).toStrictEqual({ maxToolCalls: 3 });
    expect(own.agents).toStrictEqual({
      a: { maxToolCalls: 2, maxRetries: 1 },
      b: { maxToolCalls: 0, maxRetries: 0 },
    });
  });
});

@ModelProvider({
  name: "second-provider",
  description: "Another provider of a test",
  timeout: seconds(3),
  maxStreamDuration: minutes(1),
  model: "second/model",
})
class SecondProvider {
  complete(): Promise<never> {
    return Promise.reject(new Error("no"));
  }
}

class NotAProvider {
  readonly marker = "not-a-provider";
}

describe("the runtime configuration", () => {
  it("lists each model provider once, those the application lists and those its workflows name, by name", () => {
    const assembled = asFixture<AssembledApplication>({
      providers: [TestModelProvider, NotAProvider],
      workflows: [{ modelProviders: [TestModelProvider, SecondProvider] }],
    });
    const result = providersOf(assembled);
    expect(Object.keys(result)).toEqual(["test-model-provider", "second-provider"]);
    expect(result["second-provider"]).toStrictEqual(plainDataOf(modelProviderOf(SecondProvider)));
    expect(result["test-model-provider"]).toStrictEqual(
      plainDataOf(modelProviderOf(TestModelProvider)),
    );
  });

  it("is the digest of the application without its warnings, its providers and each workflow's operational data", async () => {
    const assembled = await assembledHelp();
    expect(runtimeConfigHashOf(assembled)).toBe(
      canonicalDigest({
        application: plainDataOf(withoutKey(describedApplicationOf(assembled), "warnings")),
        providers: providersOf(assembled),
        workflows: assembled.workflows.map(operationalOf),
      }),
    );
  });
});

describe("#1527: the prompt slot of a tool that declares words for its model", () => {
  class PathDto {
    @Text({ prompt: "a path" })
    path!: string;
  }

  @Tool({
    name: "shell-tool",
    description: "Runs",
    effect: "read-only",
    input: PathDto,
    output: PathDto,
    parameterPrompts: { path: "inside the workspace" },
  })
  class ShellTool {
    execute(input: PathDto): PathDto {
      return input;
    }
  }

  @Tool({
    name: "plain-tool",
    description: "Plain",
    effect: "read-only",
    input: PathDto,
    output: PathDto,
  })
  class PlainTool {
    execute(input: PathDto): PathDto {
      return input;
    }
  }

  const agentNode = (tools: readonly Class[]) => ({
    declaration: { kind: ComponentKind.Agent, options: { tools } },
  });

  it("digests the description and the parameters its model reads; a tool that declares neither has none", () => {
    const workflow = fakeWorkflow();
    const graph = {
      nodes: new Map([
        ["a", agentNode([ShellTool, PlainTool])],
        ["b", agentNode([ShellTool])],
      ]),
    };

    expect(promptSlotsOf(asFixture<AssembledWorkflow>({ ...workflow, graph }))).toStrictEqual([
      [
        "w/tool:shell-tool",
        {
          renderedPromptDigest: canonicalDigest({
            description: "Runs",
            parameters: {
              ...jsonSchemaOf(PathDto),
              properties: { path: { type: "string", description: "a path\ninside the workspace" } },
            },
          }),
        },
      ],
    ]);
  });
});

describe("review 0.1.4: the manifest records the temperature that is sent", () => {
  @ModelProvider({
    name: "azure-manifest-provider",
    description: "Azure: sends no temperature a use left unset",
    driver: AzureOpenAIDriver({
      endpoint: "https://res.openai.azure.com",
      auth: AzureAuth.apiKey(secret("AZURE_OPENAI_API_KEY")),
    }),
    timeout: seconds(30),
    maxStreamDuration: minutes(5),
    cost: ModelCost.fromPrices({}),
    reasoning: Reasoning.off(),
    promptCaching: PromptCaching.off(),
  })
  class AzureManifestProvider {}

  @ModelProvider({
    name: "reasoning-manifest-provider",
    description: "Bedrock, reasoning unless a use says otherwise",
    driver: BedrockDriver({ region: "us-east-1" }),
    timeout: seconds(30),
    maxStreamDuration: minutes(5),
    cost: ModelCost.fromPrices({}),
    reasoning: Reasoning.on({ effort: ReasoningEffort.Low }),
    promptCaching: PromptCaching.off(),
  })
  class ReasoningManifestProvider {}

  const workflowOver = (agents: object) =>
    asFixture<AssembledWorkflow>({
      ...fakeWorkflow({
        defaults: { models: { maxTokens: 100 }, tools: { maxToolCalls: 3 } },
        agents,
      }),
      modelProviders: [AzureManifestProvider, ReasoningManifestProvider],
    });
  const digestsOf = (agents: object) =>
    Object.fromEntries(
      modelSlotsOf(workflowOver(agents)).map(([key, use]) => [
        key,
        modelOf(use).modelIdentityDigest,
      ]),
    );

  it("a model with no maxTokens anywhere has none in its slot: a decision router needs none", () => {
    const workflow = asFixture<AssembledWorkflow>({
      ...fakeWorkflow({
        defaults: { models: { temperature: 0 }, tools: { maxToolCalls: 3 } },
        agents: {},
        judges: { j: { model: "vendor/decide-1.0", modelProvider: "p" } },
      }),
      routers: [{ name: "r", model: "vendor/decide-1.0", modelProvider: "p" }],
    });
    const slots = Object.fromEntries(modelSlotsOf(workflow));

    expect(slots["w/router:r"]?.parameters).toStrictEqual({ temperature: 0 });
    expect(slots["w/judge:j"]?.parameters).toStrictEqual({ temperature: 0 });
  });

  it("on Azure an unset temperature is absent, so it digests apart from an explicit 0", () => {
    const slots = Object.fromEntries(
      modelSlotsOf(
        workflowOver({
          unset: { model: "gpt-4.1", modelProvider: "azure-manifest-provider" },
          zero: { model: "gpt-4.1", modelProvider: "azure-manifest-provider", temperature: 0 },
        }),
      ),
    );

    expect(slots["w/agent:unset"]?.parameters).toStrictEqual({ maxTokens: 100 });
    expect(slots["w/agent:zero"]?.parameters).toStrictEqual({ temperature: 0, maxTokens: 100 });
    const digests = digestsOf({
      unset: { model: "gpt-4.1", modelProvider: "azure-manifest-provider" },
      zero: { model: "gpt-4.1", modelProvider: "azure-manifest-provider", temperature: 0 },
    });
    expect(digests["w/agent:unset"]).not.toBe(digests["w/agent:zero"]);
  });

  it("beside reasoning none is sent, not even a set one: the use's own reasoning, else its provider's", () => {
    const temperature = 0.3;
    const slots = Object.fromEntries(
      modelSlotsOf(
        workflowOver({
          own: {
            model: "m",
            modelProvider: "azure-manifest-provider",
            temperature,
            thinking: Reasoning.on({ effort: ReasoningEffort.Low }),
          },
          inherited: { model: "m", modelProvider: "reasoning-manifest-provider", temperature },
          off: {
            model: "m",
            modelProvider: "reasoning-manifest-provider",
            temperature,
            thinking: "none",
          },
        }),
      ),
    );

    expect(slots["w/agent:own"]?.parameters).not.toHaveProperty("temperature");
    expect(slots["w/agent:inherited"]?.parameters).not.toHaveProperty("temperature");
    expect(slots["w/agent:off"]?.parameters).toMatchObject({ temperature });
  });

  it("any other provider sends 0 for an unset one: recorded as 0, its digest the explicit 0's, as before", () => {
    const digests = digestsOf({
      unset: { model: "m", modelProvider: "prov" },
      zero: { model: "m", modelProvider: "prov", temperature: 0 },
    });

    expect(digests["w/agent:unset"]).toBe(digests["w/agent:zero"]);
    expect(digests["w/agent:unset"]).toBe(
      modelIdentityDigest({
        provider: "prov",
        model: "m",
        generationParameters: { temperature: 0, maxTokens: 100 },
      }),
    );
  });
});
