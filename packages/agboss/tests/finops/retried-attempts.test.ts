/**
 * Review 0.1.4 M1: an attempt that was billed and then made again — its provider answered 2xx and the body broke off — is
 * recorded once, beside the attempt that answered, for a chat, a decision and an embedding, by the provider asked and by
 * a fallback; a call whose every attempt was billed records each.
 */
import { afterEach, describe, expect, it } from "vitest";
import { LiveEmbeddings, embeddingServiceOf } from "../../src/components/embeddings.js";
import { secret } from "../../src/environments/secret.js";
import { chargedCall } from "../../src/finops/charged-call.js";
import { CostSource } from "../../src/finops/cost-source.js";
import { listenToUsage } from "../../src/finops/usage-listener.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { HumanMessage } from "../../src/langchain-adapter/messages.js";
import { createProviderGateway } from "../../src/llm/gateway.js";
import {
  AnthropicDriver,
  DecisionsDriver,
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  OpenAiCompatibleEmbeddingsDriver,
} from "../../src/models/index.js";
import { ModelFailure } from "../../src/models/model-failure.js";
import type { ModelProviderType } from "../../src/models/model-provider.decorator.js";
import { ModelProviderDirectory } from "../../src/models/resolve.js";
import { RetryPolicy } from "../../src/models/retry-policy.js";
import { modelPricingOf } from "../../src/models/workflow-models.js";
import { ms, seconds, usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { instanceCalls } from "../models/gateway.js";

const KEY = secret("RETRIED_KEY");
const PRICE = { inputPerMillion: usd(1), outputPerMillion: usd(2) };
const common = {
  timeout: seconds(5),
  retryPolicy: RetryPolicy.fixed({
    maxAttempts: 2,
    delay: ms(0),
    retryOn: [ModelFailure.NetworkError],
  }),
};
const chat = {
  ...common,
  maxStreamDuration: seconds(9),
  cost: ModelCost.fromPrices({ "chat-1": PRICE, "chat-2": PRICE }),
};
const deciding = {
  ...common,
  cost: ModelCost.fromPrices({ "decide-1": PRICE, "decide-2": PRICE }),
};

@ModelProvider({ ...chat, name: "again-anthropic", driver: AnthropicDriver({ apiKey: KEY }) })
class AnthropicAgain {}

@ModelProvider({
  ...chat,
  name: "again-compatible",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://compatible.test/v1", apiKey: KEY }),
})
class CompatibleAgain {}

@ModelProvider({
  ...chat,
  name: "again-first",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://first.test/v1", apiKey: KEY }),
  fallback: { provider: AnthropicAgain, models: { "chat-1": "chat-2" } },
})
class FirstChat {}

@ModelProvider({
  ...deciding,
  name: "again-decisions-backup",
  driver: DecisionsDriver({ baseUrl: "http://backup.test/v1" }),
  model: "decide-2",
})
class DecisionsBackup {}

@ModelProvider({
  ...deciding,
  name: "again-decisions",
  driver: DecisionsDriver({ baseUrl: "http://decisions.test/v1" }),
  model: "decide-1",
  fallback: { provider: DecisionsBackup },
})
class Decisions {}

@ModelProvider({
  ...common,
  name: "again-embeddings",
  driver: OpenAiCompatibleEmbeddingsDriver({ baseUrl: "http://embeddings.test/v1", apiKey: KEY }),
  cost: ModelCost.fromPrices({ "embed-1": PRICE }),
})
class EmbeddingsAgain {}

/** A 200 whose body breaks off: its provider billed the request. */
const broken = () =>
  new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("socket hang up"));
      },
    }),
    { headers: { "content-type": "application/json" } },
  );
const anthropic = () =>
  Response.json({
    type: "message",
    model: "m",
    role: "assistant",
    stop_reason: "end_turn",
    content: [{ type: "text", text: "ok" }],
    usage: { input_tokens: 700, output_tokens: 40 },
  });
const openAi = () =>
  Response.json({
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 700, completion_tokens: 40, total_tokens: 740 },
  });
const decided = () =>
  Response.json({
    answers: { q: { type: "boolean", probability: 0.9 } },
    usage: { input_tokens: 700, output_tokens: 40 },
  });
const embedded = () =>
  Response.json({
    data: [{ index: 0, embedding: [1, 2] }],
    model: "m",
    usage: { prompt_tokens: 700, total_tokens: 700 },
  });

/** A gateway over `provider` whose requests are answered by `replies`, in turn. */
function gatewayOver(provider: ModelProviderType, replies: readonly (() => Response)[]) {
  const left = [...replies];
  const directory = ModelProviderDirectory.of([provider]);
  const gateway = createProviderGateway(directory, {
    env: { RETRIED_KEY: "example-key" },
    calls: instanceCalls(),
    send: () => {
      const reply = left.shift();
      return reply === undefined
        ? Promise.reject(new Error("one request too many"))
        : Promise.resolve(reply());
    },
  });
  return { directory, gateway, left };
}

const told = (records: readonly UsageRecord[]) =>
  records.map(({ provider, model, costSource }) => [provider, model, costSource]);

/** `work` in a step: what it was reported, what the meters heard, and how it ended. */
async function inStep(work: () => Promise<unknown>) {
  const reported: UsageRecord[] = [];
  const heard: UsageRecord[] = [];
  listenToUsage((record) => heard.push(record));
  const services = { reportUsage: (record: UsageRecord) => void reported.push(record) };
  const outcome = await runInFrame({ ...testFrame(), services }, work).catch(
    (error: unknown) => error,
  );
  return { reported, heard, outcome };
}

afterEach(() => {
  listenToUsage(undefined);
});

describe("review 0.1.4 M1: a chat attempt billed and made again", () => {
  /** One call: the records of what the answer itself does not carry. */
  async function asked(provider: ModelProviderType, name: string, replies: (() => Response)[]) {
    const { gateway, left } = gatewayOver(provider, replies);
    const settings = { model: "chat-1", modelProvider: name, maxTokens: 100, price: PRICE };
    const model = gateway.chatModel({ user: { kind: "judge", judge: "q" }, settings });
    const sent = [new HumanMessage("a question of some length")];
    const records: UsageRecord[] = [];
    const sink = (given: readonly UsageRecord[]) => records.push(...given);
    const outcome: unknown = await chargedCall(
      { caller: "judge:q", settings, sent, sink },
      (callbacks) => model.invoke(sent, { callbacks }),
    ).catch((error: unknown) => error);
    return { records, outcome, left: left.length };
  }
  const estimateOf = (provider: string, model = "chat-1") => [
    provider,
    model,
    CostSource.Estimated,
  ];

  it.each([
    ["again-anthropic", AnthropicAgain, anthropic],
    ["again-compatible", CompatibleAgain, openAi],
  ] as const)("%s: is one record beside the answer", async (name, provider, answer) => {
    const { records, outcome, left } = await asked(provider, name, [broken, answer]);

    expect(outcome).toMatchObject({ content: "ok" });
    expect(left).toBe(0);
    expect(told(records)).toEqual([estimateOf(name)]);
    expect(records[0]?.inputTokens).toBeGreaterThan(10);
    expect(records[0]?.costUsd).toBeGreaterThan(0);
  });

  it.each([
    ["again-anthropic", AnthropicAgain],
    ["again-compatible", CompatibleAgain],
  ] as const)("%s: with the last attempt billed too, each is one", async (name, provider) => {
    const { records, outcome } = await asked(provider, name, [broken, broken]);

    expect(outcome).toBeInstanceOf(Error);
    expect(told(records)).toEqual([estimateOf(name), estimateOf(name)]);
  });

  it("before a fallback answered: each attempt under the provider that billed it", async () => {
    const { records, outcome, left } = await asked(FirstChat, "again-first", [
      broken,
      broken,
      broken,
      anthropic,
    ]);

    expect(outcome).toMatchObject({ content: "ok" });
    expect(left).toBe(0);
    expect(told(records)).toEqual([
      estimateOf("again-first"),
      estimateOf("again-first"),
      estimateOf("again-anthropic", "chat-2"),
    ]);
  });

  it("in a chain that failed: each attempt of each provider is one", async () => {
    const { records, outcome } = await asked(FirstChat, "again-first", [
      broken,
      broken,
      broken,
      broken,
    ]);

    expect(outcome).toBeInstanceOf(Error);
    expect(told(records)).toEqual([
      estimateOf("again-first"),
      estimateOf("again-first"),
      estimateOf("again-anthropic", "chat-2"),
      estimateOf("again-anthropic", "chat-2"),
    ]);
  });
});

describe("review 0.1.4 M1: a decision's attempt billed and made again", () => {
  const spec = {
    caller: "judge:q",
    model: "decide-1",
    modelProvider: "again-decisions",
    request: { state: "x", questions: { q: { type: "boolean", instructions: "Is it?" } } },
  } as const;
  const estimateOf = (provider: string, model: string) => [provider, model, CostSource.Estimated];

  it("is one record beside the answer, told to the meters once", async () => {
    const { gateway } = gatewayOver(Decisions, [broken, decided]);

    const { reported, heard, outcome } = await inStep(() => gateway.decide(spec));

    const answered = ["again-decisions", "decide-1", CostSource.PriceTable];
    expect(outcome).toMatchObject({ usage: { inputTokens: 700, provider: "again-decisions" } });
    expect(told(reported)).toEqual([estimateOf("again-decisions", "decide-1")]);
    expect(told(heard)).toHaveLength(2);
    expect(told(heard)).toEqual(
      expect.arrayContaining([estimateOf("again-decisions", "decide-1"), answered]),
    );
  });

  it("before a fallback's: each attempt under the provider that billed it", async () => {
    const { gateway } = gatewayOver(Decisions, [broken, broken, broken, decided]);

    const { reported, outcome } = await inStep(() => gateway.decide(spec));

    expect(outcome).toMatchObject({ usage: { provider: "again-decisions-backup" } });
    expect(told(reported)).toEqual([
      estimateOf("again-decisions", "decide-1"),
      estimateOf("again-decisions", "decide-1"),
      estimateOf("again-decisions-backup", "decide-2"),
    ]);
  });
});

describe("review 0.1.4 M1: an embedding attempt billed and made again", () => {
  async function embedding(replies: (() => Response)[]) {
    const { directory, gateway } = gatewayOver(EmbeddingsAgain, replies);
    const service = embeddingServiceOf([EmbeddingsAgain], gateway, modelPricingOf(directory));
    if (service === undefined) throw new Error("the provider embeds");
    return inStep(() => new LiveEmbeddings("docs", service).embed("embed-1", ["some text"]));
  }

  it("is one record beside the answer's", async () => {
    const { reported } = await embedding([broken, embedded]);

    expect(told(reported)).toEqual([
      ["again-embeddings", "embed-1", CostSource.Estimated],
      ["again-embeddings", "embed-1", CostSource.PriceTable],
    ]);
    expect(reported[1]?.inputTokens).toBe(700);
  });

  it("with the last attempt billed too, each is one", async () => {
    const { reported, outcome } = await embedding([broken, broken]);

    expect(outcome).toBeInstanceOf(Error);
    expect(told(reported)).toEqual([
      ["again-embeddings", "embed-1", CostSource.Estimated],
      ["again-embeddings", "embed-1", CostSource.Estimated],
    ]);
  });
});
