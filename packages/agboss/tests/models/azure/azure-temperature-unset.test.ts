/**
 * Review 0.1.4 spec answer Q2: a temperature is set by a component, its workflow or its application — or not at all.
 * Unset, it stays unset through the cascade: Azure OpenAI and Bedrock send none (some of their models refuse one), and
 * every other provider sends its default (0), as it always has. One that is set is sent as set.
 */
import { describe, expect, it } from "vitest";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/secret.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { resolveSettings } from "../../../src/llm/registry.js";
import { AzureHandler } from "../../../src/models/azure/azure-handler.js";
import { BedrockDriver } from "../../../src/models/bedrock/bedrock-drivers.js";
import { PromptCaching, Reasoning, ReasoningEffort } from "../../../src/models/index.js";
import { driverHandlerOf } from "../../../src/models/model-driver.js";
import {
  DEFAULT_TEMPERATURE,
  sentTemperatureOf,
  temperatureOf,
  wireTemperatureOf,
} from "../../../src/models/sampling.js";
import { AzureOpenAIDriver } from "../../../src/models/azure/azure-drivers.js";
import { ModelCost, ModelProvider } from "../../../src/models/index.js";
import { minutes, seconds } from "../../../src/units/index.js";
import { completion, fakeConnection as azureConnection } from "./azure.fixture.js";
import {
  KEYS,
  MODEL as BEDROCK_MODEL,
  converse,
  fakeConnection as bedrockConnection,
} from "../bedrock/bedrock.fixture.js";

const request = (settings: { model: string; maxTokens: number; temperature?: number }) => ({
  settings,
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
});

describe("review 0.1.4 Q2: an unset temperature stays unset through the cascade", () => {
  it("set nowhere: unset; set by the defaults or the component: that one", () => {
    expect(resolveSettings({ model: "m", maxTokens: 5 }, {}).temperature).toBeUndefined();
    expect(resolveSettings({ model: "m", maxTokens: 5 }, { temperature: 0.4 }).temperature).toBe(
      0.4,
    );
    expect(
      resolveSettings({ model: "m", maxTokens: 5, temperature: 0.9 }, { temperature: 0.4 })
        .temperature,
    ).toBe(0.9);
  });

  it("a provider that always sends one sends 0 for an unset one, and the set one otherwise", () => {
    expect(DEFAULT_TEMPERATURE).toBe(0);
    expect(temperatureOf({})).toBe(0);
    expect(temperatureOf({ temperature: 0.7 })).toBe(0.7);
  });
});

describe("review 0.1.4 Q2: on the wire", () => {
  it("Azure OpenAI: an unset temperature is not sent; a set one is", async () => {
    const { connection, sent } = azureConnection([
      completion({ content: "a" }),
      completion({ content: "b" }),
    ]);
    const handler = new AzureHandler({
      auth: AzureAuth.apiKey(secret("AZURE_OPENAI_API_KEY")),
      mode: "deployments",
      apiVersion: "2025-04-01-preview",
    });

    await handler
      .chat({ ...request({ model: "gpt-4.1", maxTokens: 10 }), connection })
      .invoke([new HumanMessage("hi")]);
    await handler
      .chat({ ...request({ model: "gpt-4.1", maxTokens: 10, temperature: 0.3 }), connection })
      .invoke([new HumanMessage("hi")]);

    expect(sent[0]?.body).not.toHaveProperty("temperature");
    expect(sent[0]?.body).toMatchObject({ max_completion_tokens: 10 });
    expect(sent[1]?.body).toMatchObject({ temperature: 0.3 });
  });

  it("Bedrock: an unset temperature is not sent; a set one is (review 0.1.4 M-4)", async () => {
    const { connection, sent } = bedrockConnection([
      () => converse([{ text: "x" }]),
      () => converse([{ text: "y" }]),
    ]);
    const handler = driverHandlerOf(BedrockDriver({ region: "us-east-1" }));
    const withKeys = {
      ...connection,
      secrets: KEYS,
      environment: { AWS_ACCESS_KEY_ID: "E", AWS_SECRET_ACCESS_KEY: "F" },
    };

    for (const set of [{}, { temperature: 0 }])
      await handler
        .chat?.({
          ...request({ model: BEDROCK_MODEL, maxTokens: 10, ...set }),
          connection: withKeys,
        })
        .invoke([new HumanMessage("hi")]);

    expect(sent[0]?.body.inferenceConfig).toEqual({ maxTokens: 10 });
    expect(sent[1]?.body.inferenceConfig).toEqual({ temperature: 0, maxTokens: 10 });
  });
});

describe("review 0.1.4 M3: the temperature a driver sends for a use", () => {
  const on = Reasoning.on({ effort: ReasoningEffort.Low });

  it.each([
    // dialect, a set 0.3 with reasoning off, with it on; an unset one with it off, with it on
    ["azure-openai", 0.3, undefined, undefined, undefined],
    ["bedrock", 0.3, undefined, undefined, undefined],
    ["anthropic", 0.3, undefined, 0, undefined],
    ["gemini", 0.3, 0.3, 0, 0],
    ["openai-compatible", 0.3, 0.3, 0, 0],
    [undefined, 0.3, 0.3, 0, 0],
  ])("%s", (dialect, setOff, setOn, unsetOff, unsetOn) => {
    expect([
      wireTemperatureOf(dialect, { temperature: 0.3 }, Reasoning.off()),
      wireTemperatureOf(dialect, { temperature: 0.3 }, on),
      wireTemperatureOf(dialect, {}, undefined),
      wireTemperatureOf(dialect, {}, on),
    ]).toEqual([setOff, setOn, unsetOff, unsetOn]);
  });
});

describe("sentTemperatureOf", () => {
  @ModelProvider({
    name: "azure-sampling-provider",
    description: "Azure provider for sampling tests",
    driver: AzureOpenAIDriver({
      endpoint: "https://res.openai.azure.com",
      auth: AzureAuth.apiKey(secret("AZURE_OPENAI_API_KEY")),
    }),
    timeout: seconds(10),
    maxStreamDuration: minutes(1),
    cost: ModelCost.fromResponse(),
    reasoning: Reasoning.on({ effort: ReasoningEffort.Low }),
  })
  class AzureSamplingProvider {}

  @ModelProvider({
    name: "transport-sampling-provider",
    description: "Transport provider for sampling tests",
    timeout: seconds(10),
    maxStreamDuration: minutes(1),
    cost: ModelCost.fromResponse(),
  })
  class TransportSamplingProvider {
    complete(): Promise<never> {
      return Promise.reject(new Error("unused"));
    }
  }

  it("uses the matched provider's dialect and reasoning fallback, or defaults for non-driver/unknown providers", () => {
    const providers = [AzureSamplingProvider, TransportSamplingProvider];

    expect(
      sentTemperatureOf({ modelProvider: "azure-sampling-provider", temperature: 0.4 }, providers),
    ).toBeUndefined();
    expect(
      sentTemperatureOf(
        {
          modelProvider: "azure-sampling-provider",
          temperature: 0.4,
          reasoning: Reasoning.off(),
        },
        providers,
      ),
    ).toBe(0.4);
    expect(
      sentTemperatureOf({ modelProvider: "azure-sampling-provider" }, providers),
    ).toBeUndefined();
    expect(sentTemperatureOf({ modelProvider: "transport-sampling-provider" }, providers)).toBe(
      DEFAULT_TEMPERATURE,
    );
    expect(
      sentTemperatureOf(
        { modelProvider: "transport-sampling-provider", temperature: 0.5 },
        providers,
      ),
    ).toBe(0.5);
    expect(sentTemperatureOf({ modelProvider: "missing-provider" }, providers)).toBe(
      DEFAULT_TEMPERATURE,
    );
  });
});
