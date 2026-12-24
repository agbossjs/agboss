/**
 * Review 0.1.4 H1: a chat answer that is not streamed and cannot be used — cut inside a tool call, of another shape, no
 * JSON, broken off — was billed all the same: on every chat driver its spend is recorded once, and the call still fails.
 */
import { describe, expect, it } from "vitest";
import { AwsAuth, AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/secret.js";
import { chargedCall } from "../../../src/finops/charged-call.js";
import { CostSource } from "../../../src/finops/cost-source.js";
import type { UsageRecord } from "../../../src/finops/usage.js";
import { createProviderGateway } from "../../../src/llm/gateway.js";
import { AzureOpenAIDriver } from "../../../src/models/azure/azure-drivers.js";
import { BedrockDriver } from "../../../src/models/bedrock/bedrock-drivers.js";
import { ModelCost } from "../../../src/models/cost.js";
import { isFailoverError } from "../../../src/models/failover-error.js";
import { GeminiDriver } from "../../../src/models/gemini/gemini-drivers.js";
import {
  AnthropicDriver,
  ModelProvider,
  OpenAiCompatibleDriver,
  OpenRouterDriver,
} from "../../../src/models/index.js";
import type { ModelProviderType } from "../../../src/models/model-provider.decorator.js";
import type { ProviderFetch } from "../../../src/models/resilient-fetch.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import { TransportChatModel } from "../../../src/models/transport/transport-chat-model.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import { seconds, usd } from "../../../src/units/index.js";
import { HumanMessage } from "../../../src/langchain-adapter/messages.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { instanceCalls } from "../gateway.js";

const MODEL = "test-chat";
const PRICE = { inputPerMillion: usd(1), outputPerMillion: usd(2) };
const common = {
  timeout: seconds(5),
  maxStreamDuration: seconds(9),
  cost: ModelCost.fromPrices({ [MODEL]: PRICE }),
};
const KEY = secret("UNUSABLE_KEY");

@ModelProvider({
  ...common,
  name: "unusable-azure",
  driver: AzureOpenAIDriver({
    endpoint: "https://res.openai.azure.com",
    auth: AzureAuth.apiKey(KEY),
  }),
})
class AzureChat {}

@ModelProvider({
  ...common,
  name: "unusable-bedrock",
  driver: BedrockDriver({
    region: "us-east-1",
    auth: AwsAuth.credentials({ accessKeyId: KEY, secretAccessKey: KEY }),
  }),
})
class BedrockChat {}

@ModelProvider({
  ...common,
  name: "unusable-anthropic",
  driver: AnthropicDriver({ apiKey: KEY }),
})
class AnthropicChat {}

@ModelProvider({ ...common, name: "unusable-gemini", driver: GeminiDriver({ apiKey: KEY }) })
class GeminiChat {}

@ModelProvider({
  ...common,
  name: "unusable-compatible",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://compatible.test/v1", apiKey: KEY }),
})
class CompatibleChat {}

@ModelProvider({
  ...common,
  name: "unusable-openrouter",
  driver: OpenRouterDriver({ apiKey: KEY }),
})
class OpenRouterChat {}

const settings = { model: MODEL, maxTokens: 100, price: PRICE };
const cutArguments = { id: "c", type: "function", function: { name: "t", arguments: '{"a":' } };
const openAiUsage = { prompt_tokens: 700, completion_tokens: 40, total_tokens: 740 };

/** Each driver with an answer that reports 700 and 40 tokens and is no message. */
const DRIVERS = [
  [
    "unusable-azure",
    AzureChat,
    {
      model: "m",
      choices: [{ message: { tool_calls: [cutArguments] }, finish_reason: "length" }],
      usage: openAiUsage,
    },
  ],
  [
    "unusable-bedrock",
    BedrockChat,
    {
      output: { message: { content: [{ toolUse: { toolUseId: "c", name: "t" } }] } },
      stopReason: "max_tokens",
      usage: { inputTokens: 700, outputTokens: 40 },
    },
  ],
  [
    "unusable-anthropic",
    AnthropicChat,
    {
      type: "message",
      model: "m",
      content: [{ type: "tool_use", id: "c" }],
      usage: { input_tokens: 700, output_tokens: 40 },
    },
  ],
  [
    "unusable-gemini",
    GeminiChat,
    {
      candidates: [{ content: { parts: [] }, finishReason: "MALFORMED_FUNCTION_CALL" }],
      usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 40 },
    },
  ],
  ["unusable-compatible", CompatibleChat, { choices: [], usage: openAiUsage }],
  ["unusable-openrouter", OpenRouterChat, { choices: [], usage: openAiUsage }],
] as const;

/** One call of `provider`'s chat model that its service answers with `reply`: what was recorded, and its failure. */
async function called(
  name: string,
  provider: ModelProviderType,
  reply: () => Response,
  over: { readonly clock?: VirtualClock; readonly signal?: AbortSignal } = {},
) {
  const { clock = new VirtualClock(), signal } = over;
  const records: UsageRecord[] = [];
  const send: ProviderFetch = () => Promise.resolve(reply());
  const gateway = createProviderGateway(ModelProviderDirectory.of([provider]), {
    env: { UNUSABLE_KEY: "example-key" },
    calls: instanceCalls(clock),
    clock,
    send,
  });
  const model = gateway.chatModel({
    user: { kind: "judge", judge: "q" },
    settings: { ...settings, modelProvider: name },
  });
  const messages = [new HumanMessage("a question of some length")];
  const spec = {
    caller: "judge:q",
    settings,
    sent: messages,
    sink: (given: readonly UsageRecord[]) => records.push(...given),
  };
  const error: unknown = await chargedCall(spec, (callbacks) =>
    model.invoke(messages, { callbacks, ...(signal === undefined ? {} : { signal }) }),
  ).catch((failure: unknown) => failure);
  return { records, error };
}

/** A 200 whose body never comes: `onRead` is told when it is read. */
const stalled = (onRead: () => void) => () =>
  new Response(
    new ReadableStream<Uint8Array>({
      pull: () => {
        onRead();
        return new Promise<void>(() => undefined);
      },
    }),
    inJson,
  );

const inJson = { headers: { "content-type": "application/json" } };

describe("review 0.1.4 H1: a chat answer that cannot be used is recorded once", () => {
  it.each(DRIVERS)("%s: by the usage it reported", async (name, provider, body) => {
    const { records, error } = await called(name, provider, () => Response.json(body));

    expect(error).toBeInstanceOf(Error);
    expect(
      records.map((record) => [record.caller, record.inputTokens, record.outputTokens]),
    ).toEqual([["judge:q", 700, 40]]);
  });

  it.each(DRIVERS)("%s: a body that is no JSON, by an estimate", async (name, provider) => {
    const { records, error } = await called(
      name,
      provider,
      () => new Response("<html>a page of a proxy</html>", inJson),
    );

    expect(error).toBeInstanceOf(Error);
    expect(records).toHaveLength(1);
    expect(records[0]?.inputTokens).toBeGreaterThan(10);
    expect(records[0]?.outputTokens).toBe(10); // 30 characters
    expect(records[0]?.costSource).toBe(CostSource.Estimated);
    expect(records[0]?.costUsd).toBeGreaterThan(0);
    // the provider answered: the call is not another provider's to make again
    expect(isFailoverError(error, undefined)).toBe(false);
  });

  it.each(DRIVERS)(
    "%s: a body that breaks off, by an estimate of the request",
    async (name, provider) => {
      const broken = () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("socket hang up"));
          },
        });

      const { records, error } = await called(name, provider, () => new Response(broken(), inJson));

      expect(error).toBeInstanceOf(Error);
      expect(records.map((record) => record.outputTokens)).toEqual([0]);
      expect(records[0]?.inputTokens).toBeGreaterThan(10);
    },
  );

  it.each(DRIVERS)("%s: a body that stalls until the timeout", async (name, provider) => {
    const clock = new VirtualClock();
    const reply = stalled(() => void clock.advance(seconds(6)));

    const { records, error } = await called(name, provider, reply, { clock });

    expect(error).toBeInstanceOf(Error);
    expect(records.map((record) => record.costSource)).toEqual([CostSource.Estimated]);
    expect(records[0]?.inputTokens).toBeGreaterThan(10);
  });

  it.each(DRIVERS)("%s: a body the caller stops waiting for", async (name, provider) => {
    const stop = new AbortController();
    const reply = stalled(() => {
      stop.abort(new Error("the caller left"));
    });

    const { records, error } = await called(name, provider, reply, { signal: stop.signal });

    expect(error).toBeInstanceOf(Error);
    expect(records.map((record) => record.costSource)).toEqual([CostSource.Estimated]);
    expect(records[0]?.inputTokens).toBeGreaterThan(10);
  });

  // what decides is the content type; the text decides only when there is none
  const PAGES = [
    ["text/html; charset=utf-8", "a page of a proxy", 0],
    ["application/xhtml+xml", "a page of a proxy", 0],
    [undefined, " \n<html>a page of a proxy</html>", 0],
    [undefined, "a page of a proxy", 1],
    ["text/plain", "<html>a page of a proxy</html>", 1],
  ] as const;
  for (const [type, text, count] of PAGES)
    it.each(DRIVERS)(
      `%s: a 200 of ${type ?? "no type"} (${JSON.stringify(text)}) fails, with ${String(count)} records`,
      async (name, provider) => {
        const bytes = new TextEncoder().encode(text); // a text would give the response a type
        const init = type === undefined ? {} : { headers: { "content-type": type } };

        const { records, error } = await called(name, provider, () => new Response(bytes, init));

        expect(error).toBeInstanceOf(Error);
        expect(records).toHaveLength(count);
      },
    );

  it("the cost a gateway reported beside the usage is the record's", async () => {
    const usage = { ...openAiUsage, cost: 0.25 };

    const { records } = await called("unusable-openrouter", OpenRouterChat, () =>
      Response.json({ choices: [], usage }),
    );

    expect(records.map((record) => record.costUsd)).toEqual([usd(0.25)]);
  });

  it("a transport's answer with usage and no text is recorded by its usage", async () => {
    const records: UsageRecord[] = [];
    const usage = { inputTokens: 700, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const model = new TransportChatModel({
      settings,
      provider: "transport",
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      resilience: { provider: "transport", timeout: seconds(5), maxStreamDuration: seconds(5) },
      calls: () => Promise.resolve({ complete: () => Promise.resolve({ usage }) }),
    } as never);
    const sink = (given: readonly UsageRecord[]) => records.push(...given);

    const call = chargedCall({ caller: "judge:q", settings, sent: "q", sink }, () =>
      model.invoke("q"),
    );

    await expect(call).rejects.toThrow("must answer { text");
    expect(records.map((record) => [record.inputTokens, record.outputTokens])).toEqual([[700, 40]]);
  });
});
