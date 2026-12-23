/**
 * Review 0.1.4 spec answer Q2: a temperature is set by a component, its workflow or its application — or not at all.
 * Unset, it stays unset through the cascade: Azure OpenAI sends none (a reasoning model refuses one), and every other
 * provider sends its default (0), as it always has. One that is set is sent as set.
 */
import { describe, expect, it } from "vitest";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/secret.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { resolveSettings } from "../../../src/llm/registry.js";
import { AzureHandler } from "../../../src/models/azure/azure-handler.js";
import { BedrockDriver } from "../../../src/models/bedrock/bedrock-drivers.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import { driverHandlerOf } from "../../../src/models/model-driver.js";
import { DEFAULT_TEMPERATURE, temperatureOf } from "../../../src/models/sampling.js";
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

  it("Bedrock: an unset temperature is sent as 0, as before", async () => {
    const { connection, sent } = bedrockConnection([() => converse([{ text: "x" }])]);
    const handler = driverHandlerOf(BedrockDriver({ region: "us-east-1" }));
    const withKeys = {
      ...connection,
      secrets: KEYS,
      environment: { AWS_ACCESS_KEY_ID: "E", AWS_SECRET_ACCESS_KEY: "F" },
    };

    await handler
      .chat?.({ ...request({ model: BEDROCK_MODEL, maxTokens: 10 }), connection: withKeys })
      .invoke([new HumanMessage("hi")]);

    expect(sent[0]?.body.inferenceConfig).toMatchObject({ temperature: 0, maxTokens: 10 });
  });
});
