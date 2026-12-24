/**
 * #1618 AC4: `agboss check` for `AzureOpenAIDriver` — no table of model families refuses a setting (review 0.1.4
 * I-6: the provider says, its refusal a typed error); unknown options are checked; Entra ID asks the process for no key.
 */
import { describe, expect, it } from "vitest";
import { type AgentsConfigOf } from "../../../src/config/types.js";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { recordedOptionsOf } from "../../../src/components/option-keys.js";
import { env } from "../../../src/environments/index.js";
import { secret } from "../../../src/environments/secret.js";
import { checkModelUses } from "../../../src/models/check.js";
import {
  CacheRetention,
  ModelCost,
  ModelProvider,
  PromptCaching,
  Reasoning,
  ReasoningEffort,
} from "../../../src/models/index.js";
import { AzureOpenAIDriver } from "../../../src/models/azure/azure-drivers.js";
import { azureCapabilitiesOf } from "../../../src/models/azure/azure-capabilities.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import { modelUsesOf } from "../../../src/models/uses.js";
import { minutes, seconds, usd } from "../../../src/units/index.js";
import { providerStub } from "../stub.js";

const PRICE = { inputPerMillion: usd(2), outputPerMillion: usd(8) };
const prices = Object.fromEntries(
  [
    "gpt-4.1",
    "gpt-4o",
    "o4-mini",
    "o3",
    "gpt-5",
    "text-embedding-3-small",
    "Phi-4",
    "my-custom",
    "gpt-6",
  ].map((model) => [model, PRICE]),
);
const common = {
  timeout: seconds(30),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices(prices),
};

@ModelProvider({
  ...common,
  name: "azure-mapped-provider",
  description: "Azure OpenAI on Entra, deployments mapped",
  driver: AzureOpenAIDriver({
    endpoint: env("AZURE_OPENAI_ENDPOINT"),
    auth: AzureAuth.entraId(),
    deployments: { "gpt-4.1": env("AZURE_DEPLOYMENT"), "o4-mini": "corp-o4" },
    knownModels: ["my-custom"],
  }),
})
class MappedProvider {}

@ModelProvider({
  ...common,
  name: "azure-foundry-provider",
  description: "Foundry, any catalog model",
  driver: AzureOpenAIDriver({
    endpoint: "https://res.services.ai.azure.com",
    mode: "foundry",
    auth: AzureAuth.apiKey(secret("AZURE_KEY")),
  }),
})
class FoundryProvider {}

const config = (
  agents: AgentsConfigOf<string>["agents"],
  temperature = 0,
): AgentsConfigOf<string> => ({
  name: "check",
  version: "1",
  defaults: {
    models: { temperature, maxTokens: 1000 },
    tools: { maxToolCalls: 1 },
    uncompactedTurns: 1,
  },
  agents,
});

const problemsOf = (agents: AgentsConfigOf<string>["agents"]) =>
  checkModelUses(
    modelUsesOf(config(agents), [], {}, new Map()),
    ModelProviderDirectory.of([MappedProvider, FoundryProvider]),
    {
      env: {
        AZURE_OPENAI_ENDPOINT: "https://res.openai.azure.com",
        AZURE_DEPLOYMENT: "corp-gpt41",
      },
      send: providerStub([], []).fetch,
    },
  );

const agent = (
  model: string,
  extra: Record<string, unknown> = {},
  provider = "azure-mapped-provider",
) => ({
  model,
  modelProvider: provider,
  description: "a",
  ...extra,
});

describe("#1618 AC4: no family table behind the deployments map (review 0.1.4 I-6)", () => {
  it("refuses nothing a list of families would: a new model, a reasoning model's own settings, a catalog model — the provider says", async () => {
    expect(
      await problemsOf({
        next: agent("gpt-6", { thinking: Reasoning.on({ effort: ReasoningEffort.High }) }),
        reasoner: agent("o4-mini", { thinking: Reasoning.on({ effort: ReasoningEffort.Low }) }),
        off: agent("o3"),
        chat: agent("gpt-4.1", { cache: PromptCaching.on({ retention: CacheRetention.OneDay }) }),
        mini: agent("gpt-4o", { cache: PromptCaching.on() }),
        embed: agent("text-embedding-3-small"),
        catalog: agent("Phi-4", {}, "azure-foundry-provider"),
        unlisted: agent("Phi-4"),
      }),
    ).toEqual([]);
  });
});

describe("#1618 AC4: the driver's own checks", () => {
  it("finds an option its factory does not take", () => {
    const driver = AzureOpenAIDriver({
      endpoint: "https://x.test",
      auth: AzureAuth.entraId(),
      deploymnets: {},
    } as never);

    expect(
      recordedOptionsOf(driver).flatMap((recorded) => recorded.unknown.map((one) => one.key)),
    ).toEqual(["deploymnets"]);
  });

  it("describes its endpoint, its auth and its mode, never a secret", () => {
    expect(
      AzureOpenAIDriver({ endpoint: env("AZURE_OPENAI_ENDPOINT"), auth: AzureAuth.entraId() })
        .describes,
    ).toBe("azure-openai $AZURE_OPENAI_ENDPOINT (azure-entra-id, deployments)");
    expect(
      AzureOpenAIDriver({
        endpoint: "https://res.openai.azure.com",
        mode: "v1",
        auth: AzureAuth.apiKey(secret("AZURE_KEY")),
      }).describes,
    ).toBe("azure-openai https://res.openai.azure.com (azure-api-key, v1)");
  });

  it("keeps the mode and the version as part of the provider's identity", () => {
    const base = { endpoint: "https://x.test", auth: AzureAuth.entraId() };

    expect(AzureOpenAIDriver(base).requestFields).toMatchObject({
      mode: "deployments",
      apiVersion: "2025-04-01-preview",
    });
    expect(
      AzureOpenAIDriver({ ...base, mode: "foundry", apiVersion: "v" }).requestFields,
    ).toMatchObject({
      mode: "foundry",
      apiVersion: "v",
    });
  });
});
