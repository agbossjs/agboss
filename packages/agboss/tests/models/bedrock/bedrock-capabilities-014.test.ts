/**
 * Review 0.1.4 models-cloud I-6: no table of model families decides what a Bedrock or Azure model supports — the
 * provider does, and its refusal is its typed error (a `BedrockError` / `AzureError` of status 400). A model of a
 * new generation (Claude 5 on Bedrock, gpt-6 on Azure) is served, and none of its reasoning or caching settings is
 * refused at `agboss check` for a family list that has not heard of it.
 */
import { describe, expect, it } from "vitest";
import { bedrockCapabilitiesOf } from "../../../src/models/bedrock/bedrock-capabilities.js";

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
    // a partition's ARN is an ARN too: unlisted, not served as a plain id
    expect(
      bedrockCapabilitiesOf("arn:aws-cn:bedrock:cn-north-1:1:custom-model/a", undefined),
    ).toBeUndefined();
    expect(bedrockCapabilitiesOf(arn, [arn])).toEqual({
      model: arn,
      inputs: ["text", "image", "file"],
      parameters: ["temperature", "max_tokens"],
    });
  });
});
