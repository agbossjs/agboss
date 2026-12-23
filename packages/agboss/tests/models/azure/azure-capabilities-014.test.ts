/**
 * Review 0.1.4 models-cloud I-6: no table of model families decides what a Bedrock or Azure model supports — the
 * provider does, and its refusal is its typed error (a `BedrockError` / `AzureError` of status 400). A model of a
 * new generation (Claude 5 on Bedrock, gpt-6 on Azure) is served, and none of its reasoning or caching settings is
 * refused at `agboss check` for a family list that has not heard of it.
 */
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { azureCapabilitiesOf } from "../../../src/models/azure/azure-capabilities.js";
import { chatBodyOf, type ChatWireInput } from "../../../src/models/azure/azure-wire.js";
import {
  CacheRetention,
  PromptCaching,
  Reasoning,
  ReasoningEffort,
} from "../../../src/models/index.js";

describe("review 0.1.4 I-6: Azure serves the model it is asked for", () => {
  it.each(["gpt-6", "gpt-6-mini", "gpt-5-chat", "o4-mini", "phi-4"])(
    "%s: served, declaring nothing a family list would refuse",
    (model) => {
      expect(azureCapabilitiesOf(model)).toEqual({ model });
    },
  );
});

describe("review 0.1.4 I-6: Azure's body follows the use's reasoning, never a model name", () => {
  const input = (extra: Partial<ChatWireInput> = {}): ChatWireInput => ({
    provider: "azure-test",
    model: "gpt-6",
    bodyModel: undefined,
    mode: "deployments",
    maxTokens: 100,
    temperature: 0.5,
    reasoning: Reasoning.off(),
    promptCaching: PromptCaching.off(),
    messages: [new HumanMessage("hi")],
    tools: [],
    binding: {},
    stream: false,
    ...extra,
  });

  it("an effort on a model no list names is sent as reasoning_effort, bounded by max_completion_tokens, with no temperature", () => {
    const body = chatBodyOf(input({ reasoning: Reasoning.on({ effort: ReasoningEffort.High }) }));

    expect(body).toMatchObject({ reasoning_effort: "high", max_completion_tokens: 100 });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("max_tokens");
  });

  it("a budget is refused where the request is made: Azure takes an effort, and no budget is dropped unsaid", () => {
    expect(() =>
      chatBodyOf(
        input({ model: "o4-mini", reasoning: Reasoning.on({ budget: { tokens: 2048 } }) }),
      ),
    ).toThrow(ConfigError.Reasoning);
  });

  it("an hour of caching is refused where the request is made: Azure keeps five minutes or a day, never another unsaid", () => {
    expect(() =>
      chatBodyOf(input({ promptCaching: PromptCaching.on({ retention: CacheRetention.OneHour }) })),
    ).toThrow(
      new ConfigError.PromptCaching({ message: "Azure OpenAI caches for 5m or 24h, not 1h" }),
    );
    expect(
      chatBodyOf(input({ promptCaching: PromptCaching.on({ retention: CacheRetention.OneDay }) })),
    ).toMatchObject({ prompt_cache_retention: "24h" });
  });

  it("reasoning off with no temperature set: bounded by max_completion_tokens, no temperature, whatever the model's name", () => {
    for (const model of ["gpt-4.1", "o4-mini", "gpt-5-chat", "gpt-6"]) {
      const body = chatBodyOf(input({ model, temperature: undefined }));

      expect(body).toMatchObject({ max_completion_tokens: 100 });
      expect(body).not.toHaveProperty("temperature");
      expect(body).not.toHaveProperty("max_tokens");
      expect(body).not.toHaveProperty("reasoning_effort");
    }
  });

  it("reasoning off with a temperature set: it is sent, on any model — a model that refuses it is Azure's 400", () => {
    for (const model of ["gpt-4.1", "o3", "gpt-5-chat"])
      expect(chatBodyOf(input({ model, temperature: 0.5 }))).toMatchObject({
        max_completion_tokens: 100,
        temperature: 0.5,
      });
  });

  it("foundry mode: bounded by max_tokens, a temperature only when set; reasoning on is still an effort", () => {
    const foundry = (extra: Partial<ChatWireInput>) =>
      chatBodyOf(input({ mode: "foundry", ...extra }));

    expect(foundry({ temperature: undefined })).toMatchObject({ max_tokens: 100 });
    expect(foundry({ temperature: undefined })).not.toHaveProperty("temperature");
    expect(foundry({ temperature: undefined })).not.toHaveProperty("max_completion_tokens");
    expect(foundry({ temperature: 0.2 })).toMatchObject({ max_tokens: 100, temperature: 0.2 });
    expect(foundry({ reasoning: Reasoning.on({ effort: ReasoningEffort.Low }) })).toMatchObject({
      max_completion_tokens: 100,
      reasoning_effort: "low",
    });
  });
});
