/**
 * Review 0.1.4 models-cloud I-6: no table of model families decides what a Bedrock or Azure model supports — the
 * provider does, and its refusal is its typed error (a `BedrockError` / `AzureError` of status 400). A model of a
 * new generation (Claude 5 on Bedrock, gpt-6 on Azure) is served, and none of its reasoning or caching settings is
 * refused at `agboss check` for a family list that has not heard of it.
 */
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { HumanMessage } from "../../src/langchain-adapter/index.js";
import { bedrockCapabilitiesOf } from "../../src/models/bedrock/bedrock-capabilities.js";
import { azureCapabilitiesOf } from "../../src/models/azure/azure-capabilities.js";
import { chatBodyOf, type ChatWireInput } from "../../src/models/azure/azure-wire.js";
import {
  CacheRetention,
  PromptCaching,
  Reasoning,
  ReasoningEffort,
} from "../../src/models/index.js";

describe("review 0.1.4 I-6: Bedrock serves the model its id names", () => {
  it.each([
    "us.anthropic.claude-opus-5-20261101-v1:0",
    "anthropic.claude-sonnet-5-20261001-v1:0",
    "amazon.titan-text-premier-v1:0",
    "newvendor.model-v1:0",
  ])("%s: served, its reasoning and caching the provider's to say", (model) => {
    const capabilities = bedrockCapabilitiesOf(model, undefined);

    expect(capabilities).toEqual({ model, parameters: ["temperature", "max_tokens"] });
  });

  it("an ARN is still served only when the driver lists it", () => {
    const arn = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc";

    expect(bedrockCapabilitiesOf(arn, undefined)).toBeUndefined();
    expect(bedrockCapabilitiesOf(arn, [arn])).toEqual({
      model: arn,
      inputs: ["text", "image", "file"],
      parameters: ["temperature", "max_tokens"],
    });
  });
});

describe("review 0.1.4 I-6: Azure serves the model it is asked for", () => {
  it.each([
    ["gpt-6", "deployments"],
    ["gpt-6-mini", "v1"],
    ["gpt-5-chat", "deployments"],
    ["o4-mini", "deployments"],
    ["phi-4", "foundry"],
  ] as const)(
    "%s in %s mode: served, declaring nothing a family list would refuse",
    (model, mode) => {
      expect(azureCapabilitiesOf(model, mode, undefined)).toEqual({ model });
    },
  );
});

describe("review 0.1.4 I-6: Azure's body follows the use's reasoning, never a model name", () => {
  const input = (extra: Partial<ChatWireInput> = {}): ChatWireInput => ({
    provider: "azure-test",
    model: "gpt-6",
    bodyModel: undefined,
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
    ).toThrow(ConfigError.PromptCaching);
    expect(
      chatBodyOf(input({ promptCaching: PromptCaching.on({ retention: CacheRetention.OneDay }) })),
    ).toMatchObject({ prompt_cache_retention: "24h" });
  });
});
