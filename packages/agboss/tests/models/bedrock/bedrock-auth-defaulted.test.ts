/**
 * `BedrockDriver` and `BedrockEmbeddingsDriver` pass `authDefaulted: options.auth === undefined` to their handlers:
 * with no env vars, no workload hints and an unreachable metadata service, omitting `auth` yields
 * `ConfigError.CredentialsUnavailable`, whereas passing `AwsAuth.iam()` explicitly keeps the outage error.
 */
import { describe, expect, it } from "vitest";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import {
  BedrockDriver,
  BedrockEmbeddingsDriver,
} from "../../../src/models/bedrock/bedrock-drivers.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import { driverHandlerOf } from "../../../src/models/model-driver.js";
import { ModelProviderFailureError } from "../../../src/models/transport/failure-error.js";
import { MODEL } from "./bedrock.fixture.js";

const unreachable: typeof fetch = () => Promise.reject(new TypeError("fetch failed"));

const connectionOf = () => ({
  provider: "bedrock-test",
  baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
  apiKey: undefined,
  parameters: { region: "us-east-1" },
  secrets: {},
  environment: {},
  fetch: unreachable,
  send: unreachable,
});

describe("Bedrock drivers authDefaulted", () => {
  it("BedrockDriver treats an unreachable metadata service as CredentialsUnavailable only when auth was omitted", async () => {
    const request = {
      settings: { model: MODEL, maxTokens: 16 },
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
    };

    const defaulted = await driverHandlerOf(BedrockDriver({ region: "us-east-1" }))
      .chat?.({ ...request, connection: connectionOf() })
      .invoke([new HumanMessage("hi")])
      .catch((error: unknown) => error);
    const explicit = await driverHandlerOf(
      BedrockDriver({ region: "us-east-1", auth: AwsAuth.iam() }),
    )
      .chat?.({ ...request, connection: connectionOf() })
      .invoke([new HumanMessage("hi")])
      .catch((error: unknown) => error);

    expect(defaulted).toBeInstanceOf(ConfigError.CredentialsUnavailable);
    expect(explicit).toBeInstanceOf(ModelProviderFailureError);
  });

  it("BedrockEmbeddingsDriver treats an unreachable metadata service as CredentialsUnavailable only when auth was omitted", async () => {
    const defaulted = await driverHandlerOf(BedrockEmbeddingsDriver({ region: "us-east-1" }))
      .embed?.({
        model: "amazon.titan-embed-text-v2:0",
        texts: ["hello"],
        connection: connectionOf(),
      })
      .catch((error: unknown) => error);
    const explicit = await driverHandlerOf(
      BedrockEmbeddingsDriver({ region: "us-east-1", auth: AwsAuth.iam() }),
    )
      .embed?.({
        model: "amazon.titan-embed-text-v2:0",
        texts: ["hello"],
        connection: connectionOf(),
      })
      .catch((error: unknown) => error);

    expect(defaulted).toBeInstanceOf(ConfigError.CredentialsUnavailable);
    expect(explicit).toBeInstanceOf(ModelProviderFailureError);
  });
});
