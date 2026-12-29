/**
 * #1618 AC1, AC3 and AC5: the edges of what runs — the chat model's tokens and spend, the handlers' one transport a
 * connection, the drivers' settings, the lazy model's labels and the guard's reading of a stream's frames.
 */
import { describe, expect, it, vi } from "vitest";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { AwsCredentialSource } from "../../../src/cloud/aws-credentials.js";
import { recordedOptionsOf } from "../../../src/components/option-keys.js";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { BedrockChatModel } from "../../../src/models/bedrock/bedrock-chat-model.js";
import {
  BedrockDriver,
  BedrockEmbeddingsDriver,
} from "../../../src/models/bedrock/bedrock-drivers.js";
import { BedrockEmbeddingsHandler } from "../../../src/models/bedrock/bedrock-embeddings.js";
import { BedrockHandler } from "../../../src/models/bedrock/bedrock-handler.js";
import { LazyBedrockHandler } from "../../../src/models/bedrock/bedrock-lazy.js";
import { BedrockTransport } from "../../../src/models/bedrock/bedrock-transport.js";
import { AwsSignalScanner } from "../../../src/models/calls/aws-event-stream-signals.js";
import { blockOfPart } from "../../../src/models/content.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { PromptCaching, Reasoning, ReasoningEffort } from "../../../src/models/index.js";
import { env } from "../../../src/environments/index.js";
import { failureOfStatus } from "../../../src/models/model-failure.js";
import { partialSpendOf } from "../../../src/models/transport/stream-partial.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { encodeAwsFrame } from "../../cloud/aws-event-stream-encoder.js";
import {
  BASE_URL,
  END,
  KEYS,
  MODEL,
  REGION,
  START,
  apiError,
  chatOn,
  converse,
  drain,
  eventStream,
  fakeConnection,
  frame,
  textFrames,
  toolFrames,
} from "./bedrock.fixture.js";
import { secret } from "../../../src/environments/index.js";

/** Keys held in secrets: the descriptor of a driver that signs with keys. */
const KEYS_AUTH = AwsAuth.credentials({
  accessKeyId: secret("AWS_ACCESS_KEY_ID"),
  secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
});

const hi = [new HumanMessage("hi")];
const runManager = () => ({ handleLLMNewToken: vi.fn(() => Promise.resolve()) });

describe("#1618 AC1: the chat model tells what it is and what it spent", () => {
  it("is a bedrock model whose LangSmith parameters are its provider's, model's and settings", () => {
    const { connection } = fakeConnection([]);
    const model = chatOn(connection);

    expect(model._llmType()).toBe("bedrock");
    expect(model.getLsParams({})).toMatchObject({
      ls_provider: "bedrock-test",
      ls_model_name: MODEL,
      ls_temperature: 0.2,
      ls_max_tokens: 2000,
    });
    expect(model.bindTools([])).toBeInstanceOf(BedrockChatModel);
    const reasoningModel = chatOn(connection, {
      reasoning: Reasoning.on({ effort: ReasoningEffort.Low }),
    });
    expect(reasoningModel.getLsParams({}).ls_temperature).toBeUndefined();
    const lazyModel = new LazyBedrockHandler({ auth: KEYS_AUTH }).chat({
      settings: { model: MODEL, temperature: 0.2, maxTokens: 2000 },
      reasoning: Reasoning.on({ effort: ReasoningEffort.Low }),
      promptCaching: PromptCaching.off(),
      connection,
    });
    expect(lazyModel.getLsParams({}).ls_temperature).toBeUndefined();
  });

  it("carries the usage reported by a malformed 200 Converse response as partial spend", async () => {
    const { connection } = fakeConnection([
      Response.json({
        output: {},
        usage: {
          inputTokens: 12,
          outputTokens: 6,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 2,
        },
      }),
    ]);

    const failure = await chatOn(connection)
      ._generate(hi, {})
      .catch((error: unknown) => error);

    expect(partialSpendOf(failure)).toEqual({
      usage: { inputTokens: 17, outputTokens: 6, cacheReadTokens: 3, cacheWriteTokens: 2 },
      cacheWrite1hTokens: 0,
    });
  });

  it("an input the model cannot take names the provider and the model", async () => {
    const { connection } = fakeConnection([]);
    const audio = blockOfPart({ kind: "audio", mediaType: "audio/mpeg", data: "QUJD" });

    const failure = await chatOn(connection)
      .invoke([new HumanMessage({ content: [audio] })])
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({ provider: "bedrock-test", model: MODEL });
  });

  it("a whole answer's text goes to the run manager once, an answer with no text not at all", async () => {
    const withText = fakeConnection([converse([{ text: "hello" }])]);
    const toolOnly = fakeConnection([
      converse([{ toolUse: { toolUseId: "a", name: "n", input: {} } }]),
    ]);
    const first = runManager();
    const second = runManager();

    await chatOn(withText.connection)._generate(hi, {}, first as never);
    await chatOn(toolOnly.connection)._generate(hi, {}, second as never);

    expect(first.handleLLMNewToken.mock.calls).toEqual([["hello"]]);
    expect(second.handleLLMNewToken).not.toHaveBeenCalled();
  });

  it("each streamed chunk with text goes to the run manager with the chunk, one with none does not", async () => {
    const { connection } = fakeConnection([
      eventStream([START(), ...textFrames("ab"), ...toolFrames(1, "t", "n", "{}"), ...END()]),
    ]);
    const manager = runManager();

    const chunks = await drain(chatOn(connection)._streamResponseChunks(hi, {}, manager as never));

    expect(manager.handleLLMNewToken.mock.calls).toHaveLength(1);
    expect(manager.handleLLMNewToken.mock.calls[0]).toEqual([
      "ab",
      undefined,
      undefined,
      undefined,
      undefined,
      { chunk: chunks[0] },
    ]);
  });

  it("a stream that ends before its metadata says so and carries the input estimated from the request without its media", async () => {
    const media = "A".repeat(3000);
    const { connection, sent } = fakeConnection([
      eventStream([
        START(),
        ...textFrames("abcd"),
        frame("messageStop", { stopReason: "end_turn" }),
      ]),
    ]);
    const image = blockOfPart({ kind: "image", mediaType: "image/png", data: media });

    const failure = await drain(
      chatOn(connection)._streamResponseChunks(
        [new HumanMessage({ content: [{ type: "text", text: "look" }, image] })],
        {},
      ),
    ).catch((error: unknown) => error);

    const bodyText = sent[0]?.bodyText ?? "";
    expect(bodyText).toContain(media);
    expect((failure as Error).message).toContain("the stream ended before it was complete");
    expect(partialSpendOf(failure)?.usage).toEqual({
      inputTokens: Math.ceil(bodyText.replace(media, "").length / 3),
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("a failure before the message started is the failure itself, whatever was thrown", async () => {
    // a body that fails with a value that is no error object: it is the call's failure as it is
    const boom = "boom, not an error object";
    const { connection } = fakeConnection([
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(boom);
            },
          }),
          { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } },
        ),
    ]);

    const failure = await drain(chatOn(connection)._streamResponseChunks(hi, {})).catch(
      (error: unknown) => error,
    );

    expect(failure).toBe(boom);
  });
});

describe("#1618 AC1: a transport a connection", () => {
  const request = (connection: ProviderConnection) => ({
    settings: { model: MODEL, temperature: 0, maxTokens: 10 },
    reasoning: Reasoning.off(),
    promptCaching: PromptCaching.off(),
    connection,
  });
  const counted = (reads: { n: number }, fetchOf?: typeof fetch): ProviderConnection => {
    const { connection } = fakeConnection([() => converse([{ text: "x" }])]);
    return {
      provider: "bedrock-test",
      get baseUrl() {
        reads.n += 1;
        return BASE_URL;
      },
      apiKey: undefined,
      parameters: { region: REGION },
      secrets: KEYS,
      fetch: fetchOf ?? connection.fetch,
      send: fetchOf ?? connection.fetch,
    };
  };

  it("the chat models of one connection share one transport, those of another do not", () => {
    const reads = { n: 0 };
    const handler = new BedrockHandler({ auth: KEYS_AUTH });
    const one = counted(reads);

    handler.chat(request(one));
    handler.chat(request(one));
    expect(reads.n).toBe(1);
    handler.chat(request(counted(reads)));
    expect(reads.n).toBe(2);
  });

  it("the embeddings of one connection share one transport", async () => {
    const reads = { n: 0 };
    const answer = () => Response.json({ embedding: [1, 0], inputTextTokenCount: 1 });
    const { connection } = fakeConnection([answer]);
    const one = counted(reads, connection.fetch);
    const handler = new BedrockEmbeddingsHandler({ auth: KEYS_AUTH }, undefined, true);
    const embed = () =>
      handler.embed({ model: "amazon.titan-embed-text-v2:0", texts: ["a"], connection: one });

    await embed();
    await embed();

    expect(reads.n).toBe(1);
  });

  it("no texts is no request for any model: Cohere and a model of no family answer nothing too", async () => {
    const { connection, sent } = fakeConnection([]);
    const handler = new BedrockEmbeddingsHandler({ auth: KEYS_AUTH }, undefined, true);
    const empty = (model: string) =>
      handler.embed({ model, texts: [], connection: { ...connection, secrets: KEYS } });

    expect(await empty("cohere.embed-v4:0")).toEqual({ vectors: [], inputTokens: 0 });
    expect(await empty("anthropic.claude")).toEqual({ vectors: [], inputTokens: 0 });
    expect(sent).toHaveLength(0);
  });

  it("a guardrail is sent only when its identifier and its version are both named", async () => {
    const send = async (parameters: Record<string, string>) => {
      const { connection, sent } = fakeConnection([() => converse([{ text: "x" }])]);
      await new BedrockHandler({ auth: KEYS_AUTH })
        .chat(
          request({ ...connection, parameters: { region: REGION, ...parameters }, secrets: KEYS }),
        )
        .invoke(hi);
      return sent[0]?.body.guardrailConfig;
    };

    expect(await send({ guardrailIdentifier: "g" })).toBeUndefined();
    expect(await send({ guardrailVersion: "1" })).toBeUndefined();
    expect(await send({ guardrailIdentifier: "g", guardrailVersion: "1" })).toEqual({
      guardrailIdentifier: "g",
      guardrailVersion: "1",
    });
  });

  it("the lazy chat model carries the labels of its call", () => {
    const { connection } = fakeConnection([]);
    const model = new LazyBedrockHandler({ auth: KEYS_AUTH }).chat(request(connection));

    expect(model.getLsParams({})).toEqual({
      ls_provider: "bedrock-test",
      ls_model_type: "chat",
      ls_model_name: MODEL,
      ls_temperature: 0,
      ls_max_tokens: 10,
    });
  });
});

describe("#1618 AC1: the transport renews the keys it was refused", () => {
  const over = (replies: Parameters<typeof fakeConnection>[0]) => {
    const { connection, sent } = fakeConnection(replies);
    const clock = new VirtualClock();
    const source = new AwsCredentialSource({
      auth: { kind: "credentials", keys: KEYS },
      region: REGION,
      environment: {},
      fetch: connection.fetch,
      clock,
    });
    const transport = new BedrockTransport({
      baseUrl: BASE_URL,
      region: REGION,
      fetch: connection.fetch,
      source,
      clock,
    });
    return { transport, sent, rejected: vi.spyOn(source, "rejected") };
  };
  const call = { model: "m:1", operation: "converse" as const, body: "{}" };

  it("tells its source which key the service refused, for an expired token only", async () => {
    const expired = over([apiError(403, "ExpiredTokenException"), converse([{ text: "x" }])]);
    const denied = over([apiError(403, "AccessDeniedException")]);

    await expired.transport.post(call);
    await denied.transport.post(call).catch(() => undefined);

    expect(expired.rejected).toHaveBeenCalledExactlyOnceWith(KEYS.accessKeyId);
    expect(denied.rejected).not.toHaveBeenCalled();
  });
});

describe("#1618 AC1: the drivers' settings and identity", () => {
  it("a driver with no headers, no base URL and no guardrail keeps none of those keys", () => {
    const driver = BedrockDriver({ region: "us-east-1" });

    expect(Object.keys(driver.settings)).toEqual(["baseUrl", "parameters", "secrets"]);
    expect(Object.keys(driver.settings.parameters ?? {})).toEqual(["region"]);
    expect(Object.keys(driver.requestFields)).toEqual(["auth"]);
  });

  it("an embeddings driver with no batch size keeps none, and each driver names its factory", () => {
    const driver = BedrockEmbeddingsDriver({
      region: env("AWS_REGION"),
      auth: AwsAuth.iam(),
    });

    expect(Object.keys(driver.requestFields)).toEqual(["auth", "normalize"]);
    expect(Object.keys(driver.settings)).toEqual(["baseUrl", "parameters", "secrets"]);
    expect(recordedOptionsOf(driver).map((one) => one.decorator)).toEqual([
      "BedrockEmbeddingsDriver",
    ]);
    expect(
      recordedOptionsOf(BedrockDriver({ region: "us-east-1" })).map((one) => one.decorator),
    ).toEqual(["BedrockDriver"]);
  });
});

describe("#1618 AC5: what the guard reads of a frame", () => {
  const scan = (bytes: Uint8Array) => new AwsSignalScanner().push(bytes);
  const content = [{ kind: "content" }];
  const delta = (fields: unknown) => scan(frame("contentBlockDelta", { delta: fields }));

  it("a delta is content when it brings text, tool input, reasoning, its signature or redacted reasoning", () => {
    expect(delta({ text: "a" })).toEqual(content);
    expect(delta({ toolUse: { input: "{" } })).toEqual(content);
    expect(delta({ reasoningContent: { text: "t" } })).toEqual(content);
    expect(delta({ reasoningContent: { signature: "s" } })).toEqual(content);
    expect(delta({ reasoningContent: { redactedContent: "r" } })).toEqual(content);
  });

  it("a delta that brings nothing, or only what is no text, is no content", () => {
    expect(delta({})).toEqual([]);
    expect(delta({ text: "" })).toEqual([]);
    expect(delta({ text: 5 })).toEqual([]);
    expect(delta({ toolUse: { input: "" } })).toEqual([]);
    expect(delta({ toolUse: { input: 5 } })).toEqual([]);
    expect(delta({ reasoningContent: { text: "" } })).toEqual([]);
    expect(delta({ reasoningContent: { signature: 5 } })).toEqual([]);
    expect(delta({ reasoningContent: { redactedContent: "" } })).toEqual([]);
    expect(delta(null)).toEqual([]);
    expect(delta("text")).toEqual([]);
    expect(scan(frame("contentBlockDelta", {}))).toEqual([]);
  });

  it("only a delta event's delta is content: another event with one is not", () => {
    expect(scan(frame("contentBlockStop", { delta: { text: "a" } }))).toEqual([]);
    expect(scan(frame("messageStart", { delta: { text: "a" } }))).toEqual([]);
  });

  it("a tool's start is content, another start is not, and a payload that is no object says nothing", () => {
    expect(scan(frame("contentBlockStart", { start: { toolUse: { name: "n" } } }))).toEqual(
      content,
    );
    expect(scan(frame("contentBlockStart", { start: {} }))).toEqual([]);
    expect(scan(frame("contentBlockStart", {}))).toEqual([]);
    expect(scan(frame("contentBlockStop", { start: { toolUse: {} } }))).toEqual([]);
    const notJson = (eventType: string) => scan(encodeAwsFrame({ eventType, payload: "no" }));
    expect(notJson("contentBlockStart")).toEqual([]);
    expect(notJson("contentBlockDelta")).toEqual([]);
    expect(notJson("messageStart")).toEqual([]);
    for (const payload of ["null", "5", '"x"', "[]"]) {
      expect(scan(encodeAwsFrame({ eventType: "contentBlockStart", payload }))).toEqual([]);
      expect(scan(encodeAwsFrame({ eventType: "contentBlockDelta", payload }))).toEqual([]);
    }
  });

  it("the metadata frame ends the stream, whatever it holds, and no other frame does", () => {
    expect(scan(frame("metadata", { usage: {} }))).toEqual([{ kind: "end" }]);
    expect(scan(encodeAwsFrame({ eventType: "metadata", payload: "no" }))).toEqual([
      { kind: "end" },
    ]);
    expect(scan(frame("messageStop", {}))).toEqual([]);
    expect(scan(frame("messageStart", {}))).toEqual([]);
  });

  it("an exception frame is an error with its message and the failure its status means", () => {
    const exception = (exceptionType: string | undefined, payload: string) =>
      scan(encodeAwsFrame({ messageType: "exception", exceptionType, payload }));

    expect(exception("throttlingException", JSON.stringify({ message: "slow" }))).toEqual([
      { kind: "error", message: "slow", failure: failureOfStatus(429) },
    ]);
    for (const payload of [JSON.stringify({ message: 5 }), JSON.stringify({}), "no", '"x"'])
      expect(exception("validationException", payload)).toEqual([
        { kind: "error", message: "the stream failed", failure: undefined },
      ]);
    expect(exception(undefined, "{}")).toEqual([
      { kind: "error", message: "the stream failed", failure: failureOfStatus(500) },
    ]);
  });

  it("any bytes are progress, none are not, and a scanner that has read nothing has progressed none", () => {
    const scanner = new AwsSignalScanner();

    expect(scanner.progressed).toBe(false);
    scanner.push(new Uint8Array(0));
    expect(scanner.progressed).toBe(false);
    scanner.push(frame("messageStart", {}));
    expect(scanner.progressed).toBe(true);
    scanner.push(new Uint8Array(0));
    expect(scanner.progressed).toBe(false);
    expect(scanner.finish()).toEqual([]);
  });
});
