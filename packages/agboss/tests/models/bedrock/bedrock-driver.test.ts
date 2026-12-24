/**
 * #1618 AC1 and AC4: `BedrockDriver` and `BedrockEmbeddingsDriver` as values — a chat and an embeddings driver of their
 * dialects, what they keep of their settings (the references unread, the secrets apart, the auth declared), and
 * the handler that loads on its first call, over the connection a provider gives it.
 */
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { env, secret } from "../../../src/environments/index.js";
import { driverHandlerOf, isModelDriver } from "../../../src/models/model-driver.js";
import { ModelKind } from "../../../src/models/model-kind.js";
import { LazyChatModel } from "../../../src/models/lazy-chat-model.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import {
  BedrockDriver,
  BedrockEmbeddingsDriver,
  bedrockEndpointOf,
} from "../../../src/models/bedrock/bedrock-drivers.js";
import { MODEL, converse, fakeConnection } from "./bedrock.fixture.js";

const KEYS = { accessKeyId: "AKID", secretAccessKey: "SECRET" };

describe("#1618 AC1: BedrockDriver", () => {
  it("is a chat driver of the dialect bedrock, in the IAM role by default, endpoint derived from its region", () => {
    const driver = BedrockDriver({ region: env("AWS_REGION") });

    expect(isModelDriver(driver)).toBe(true);
    expect(driver.kind).toBe(ModelKind.Chat);
    expect(driver.dialect).toBe("bedrock");
    expect(driver.auth).toBe("aws-iam");
    expect(driver.settings.parameters).toEqual({ region: env("AWS_REGION") });
    expect(driver.settings.secrets).toEqual({});
    expect(driver.settings.baseUrl).toBe("bedrock-runtime://$AWS_REGION");
    expect(driver.requestFields).toEqual({ auth: "iam" });
    expect(driver.endpointOf?.({ region: "eu-west-1" })).toBe(
      "https://bedrock-runtime.eu-west-1.amazonaws.com",
    );
  });

  it("keeps its auth, guardrail, base URL, headers and models as part of its settings and identity", () => {
    const driver = BedrockDriver({
      region: "us-east-1",
      auth: AwsAuth.credentials({
        accessKeyId: secret("K"),
        secretAccessKey: secret("S"),
        sessionToken: secret.optional("T"),
      }),
      baseUrl: "https://vpce.test",
      headers: { "x-team": "a" },
      guardrail: { guardrailIdentifier: "gr-1", guardrailVersion: env("GR_VERSION") },
      knownModels: ["arn:aws:bedrock:us-east-1:1:application-inference-profile/a"],
    });

    expect(driver.auth).toBe("aws-credentials");
    expect(driver.settings.headers).toEqual({ "x-team": "a" });
    expect(driver.settings.parameters).toMatchObject({
      region: "us-east-1",
      baseUrl: "https://vpce.test",
      guardrailIdentifier: "gr-1",
      guardrailVersion: env("GR_VERSION"),
    });
    expect(Object.keys(driver.settings.secrets ?? {})).toEqual([
      "accessKeyId",
      "secretAccessKey",
      "sessionToken",
    ]);
    expect(driver.requestFields).toEqual({
      auth: "credentials",
      knownModels: ["arn:aws:bedrock:us-east-1:1:application-inference-profile/a"],
    });
    expect(driver.describes).toBe("bedrock us-east-1 (aws-credentials)");
    expect(driver.knownModels).toBeUndefined();
    expect(bedrockEndpointOf({ region: "us-east-1", baseUrl: "https://vpce.test" })).toBe(
      "https://vpce.test",
    );
  });

  it("makes its handler lazily: a chat model that is the real one on its first call, over the connection's keys", async () => {
    const { connection, sent } = fakeConnection([converse([{ text: "lazy" }])], {
      parameters: { region: "us-east-1" },
    });
    const handler = driverHandlerOf(
      BedrockDriver({
        region: "us-east-1",
        auth: AwsAuth.credentials({ accessKeyId: secret("K"), secretAccessKey: secret("S") }),
      }),
    );

    const model = handler.chat?.({
      settings: { model: MODEL, temperature: 0, maxTokens: 10 },
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      connection: { ...connection, secrets: KEYS },
    });
    const answer = await model?.invoke([new HumanMessage("hi")]);

    expect(model).toBeInstanceOf(LazyChatModel);
    expect(answer?.content).toBe("lazy");
    expect(sent[0]?.headers.authorization).toContain("Credential=AKID/");
    expect(sent[0]?.headers["x-amz-security-token"]).toBeUndefined();
  });

  it("sends the guardrail of the connection's settings, and none when it is not named", async () => {
    const { connection, sent } = fakeConnection([() => converse([{ text: "x" }])], {
      parameters: { region: "us-east-1", guardrailIdentifier: "gr-1", guardrailVersion: "DRAFT" },
    });
    const handler = driverHandlerOf(BedrockDriver({ region: "us-east-1" }));
    const request = {
      settings: { model: MODEL, temperature: 0, maxTokens: 10 },
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
    };
    const withKeys = {
      ...connection,
      secrets: KEYS,
      environment: { AWS_ACCESS_KEY_ID: "E", AWS_SECRET_ACCESS_KEY: "F" },
    };

    await handler.chat?.({ ...request, connection: withKeys }).invoke([new HumanMessage("hi")]);
    await handler
      .chat?.({ ...request, connection: { ...withKeys, parameters: { region: "us-east-1" } } })
      .invoke([new HumanMessage("hi")]);

    expect(sent[0]?.body.guardrailConfig).toEqual({
      guardrailIdentifier: "gr-1",
      guardrailVersion: "DRAFT",
    });
    expect(sent[1]?.body.guardrailConfig).toBeUndefined();
    expect(sent[0]?.headers.authorization).toContain("Credential=E/");
  });

  it("serves the capabilities of a model by its id, through the handler, with no request", async () => {
    const { connection, sent } = fakeConnection([]);
    const handler = driverHandlerOf(
      BedrockDriver({ region: "us-east-1", knownModels: ["arn:aws:bedrock:x"] }),
    );

    expect(await handler.capabilities?.(MODEL, connection)).toEqual({
      model: MODEL,
      parameters: ["temperature", "max_tokens"],
    });
    expect(await handler.capabilities?.("arn:aws:bedrock:x", connection)).toMatchObject({
      model: "arn:aws:bedrock:x",
    });
    expect(await handler.capabilities?.("arn:aws:bedrock:y", connection)).toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  it("refuses a chat call whose region or access key is not usable, naming the setting and no value", async () => {
    const handler = driverHandlerOf(
      BedrockDriver({
        region: "us-east-1",
        auth: AwsAuth.credentials({ accessKeyId: secret("K"), secretAccessKey: secret("S") }),
      }),
    );
    const request = {
      settings: { model: MODEL, temperature: 0, maxTokens: 10 },
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
    };
    const noRegion = fakeConnection([], { parameters: {} });
    const noKeys = fakeConnection([]);

    await expect(
      handler
        .chat?.({ ...request, connection: { ...noRegion.connection, secrets: KEYS } })
        .invoke([new HumanMessage("hi")]),
    ).rejects.toThrow(/AWS region is missing/);
    await expect(
      handler
        .chat?.({ ...request, connection: noKeys.connection })
        .invoke([new HumanMessage("hi")]),
    ).rejects.toThrow(/AwsAuth.credentials has no access key/);
  });
});

describe("#1618 AC3: BedrockEmbeddingsDriver", () => {
  it("is an embeddings driver of its dialect: its limits, its models, its normalize and its auth kept", () => {
    const driver = BedrockEmbeddingsDriver({
      region: "us-east-1",
      maxBatchSize: 8,
      knownModels: ["amazon.titan-embed-text-v2:0"],
      normalize: false,
    });

    expect(driver.kind).toBe(ModelKind.Embeddings);
    expect(driver.dialect).toBe("bedrock-embeddings");
    expect(driver.requestFields).toEqual({ auth: "iam", normalize: false, maxBatchSize: 8 });
    expect(driver.knownModels).toEqual(["amazon.titan-embed-text-v2:0"]);
    expect(driver.describes).toBe("bedrock-embeddings us-east-1 (aws-iam)");
    expect(BedrockEmbeddingsDriver({ region: "us-east-1" }).requestFields).toEqual({
      auth: "iam",
      normalize: true,
    });
  });

  it("serves only the models it knows, through the handler", async () => {
    const { connection } = fakeConnection([]);
    const handler = driverHandlerOf(
      BedrockEmbeddingsDriver({ region: "us-east-1", knownModels: ["cohere.embed-v4:0"] }),
    );

    expect(await handler.capabilities?.("cohere.embed-v4:0", connection)).toEqual({
      model: "cohere.embed-v4:0",
      inputs: ["text"],
    });
    expect(
      await handler.capabilities?.("amazon.titan-embed-text-v2:0", connection),
    ).toBeUndefined();
    expect(
      await driverHandlerOf(BedrockEmbeddingsDriver({ region: "us-east-1" })).capabilities?.(
        "gpt-4",
        connection,
      ),
    ).toBeUndefined();
  });
});
