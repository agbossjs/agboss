/**
 * Review 0.1.4 M1: a streamed call whose provider answers 2xx and ends before any content,
 * on every chat driver, and down a chain whose breaker the primary's failure opens. Each billed attempt is one record.
 */
import { describe, expect, it } from "vitest";
import { AwsAuth, AzureAuth } from "../../src/cloud/auth-descriptors.js";
import { secret } from "../../src/environments/secret.js";
import { answeredUsageOf, chargedCall } from "../../src/finops/charged-call.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { HumanMessage } from "../../src/langchain-adapter/messages.js";
import { createProviderGateway } from "../../src/llm/gateway.js";
import {
  AnthropicDriver,
  AzureOpenAIDriver,
  BedrockDriver,
  CircuitBreakerPolicy,
  GeminiDriver,
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  OpenRouterDriver,
  VertexGeminiDriver,
} from "../../src/models/index.js";
import type { ChatModelDriver } from "../../src/models/index.js";
import { ModelFailure } from "../../src/models/model-failure.js";
import type { ModelProviderType } from "../../src/models/model-provider.decorator.js";
import { ModelProviderDirectory } from "../../src/models/resolve.js";
import { RetryPolicy } from "../../src/models/retry-policy.js";
import { minutes, ms, seconds, usd } from "../../src/units/index.js";
import { END, START, stream, textEvents } from "../models/anthropic/anthropic.fixture.js";
import { instanceCalls } from "../models/gateway.js";
import { StreamAsker } from "../models/streaming/streamed-client.js";

const KEY = secret("CHAIN_KEY");
const PRICE = { inputPerMillion: usd(1), outputPerMillion: usd(2) };
const common = {
  timeout: seconds(5),
  maxStreamDuration: seconds(9),
  retryPolicy: RetryPolicy.fixed({
    maxAttempts: 2,
    delay: ms(0),
    retryOn: [ModelFailure.NetworkError, ModelFailure.Timeout],
  }),
  cost: ModelCost.fromPrices({ "chat-1": PRICE }),
};
const aws = AwsAuth.credentials({ accessKeyId: KEY, secretAccessKey: KEY });

@ModelProvider({ ...common, name: "chain-backup", driver: AnthropicDriver({ apiKey: KEY }) })
class Backup {}

const over = (driver: ChatModelDriver, isChain = false): ModelProviderType => {
  @ModelProvider({
    ...common,
    name: "chain-first",
    driver,
    ...(isChain
      ? {
          fallback: { provider: Backup },
          circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
            failureThreshold: 1,
            failureWindow: minutes(1),
            openDuration: minutes(1),
          }),
        }
      : {}),
  })
  class First {}
  return First;
};

const empty = (url: string) =>
  new Response(new Uint8Array(), {
    headers: {
      "content-type": url.includes("bedrock")
        ? "application/vnd.amazon.eventstream"
        : "text/event-stream",
    },
  });
/** Some text of an OpenAI stream, then its end without the word that it is complete. */
const cutText = () =>
  new Response(
    `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "twelve chars" }, finish_reason: null }] })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

async function asked(provider: ModelProviderType, replies: ((url: string) => Response)[]) {
  const left = [...replies];
  const gateway = createProviderGateway(ModelProviderDirectory.of([provider]), {
    env: { CHAIN_KEY: "example-key" },
    calls: instanceCalls(),
    send: (given) => {
      const url = given instanceof Request ? given.url : given.toString();
      if (url.startsWith("http://metadata.google.internal"))
        return Promise.resolve(Response.json({ access_token: "t", expires_in: 360_000 }));
      const reply = left.shift();
      return reply === undefined
        ? Promise.reject(new Error("one request too many"))
        : Promise.resolve(reply(url));
    },
  });
  const settings = { model: "chat-1", modelProvider: "chain-first", maxTokens: 100, price: PRICE };
  const model = gateway.chatModel({ user: { kind: "judge", judge: "q" }, settings });
  const sent = [new HumanMessage("a question of some length")];
  const records: UsageRecord[] = [];
  const sink = (given: readonly UsageRecord[]) => void records.push(...given);
  const spec = { caller: "judge:q", settings, sent, sink };
  const outcome: unknown = await chargedCall(
    spec,
    (callbacks) => model.invoke(sent, { callbacks }),
    [new StreamAsker()],
  )
    .then((answer) => {
      records.push(answeredUsageOf(spec, answer));
      return answer;
    })
    .catch((error: unknown) => error);
  return { records, outcome, left: left.length };
}
const told = (records: readonly UsageRecord[]) =>
  records.map((one) => [one.provider, one.costSource, one.outputTokens]);
const FIRST = ["chain-first", "estimated", 0];

describe("a stream that ends before any content, twice", () => {
  it.each([
    ["anthropic", AnthropicDriver({ apiKey: KEY })],
    [
      "azure",
      AzureOpenAIDriver({ endpoint: "https://res.openai.azure.com", auth: AzureAuth.apiKey(KEY) }),
    ],
    ["bedrock", BedrockDriver({ region: "us-east-1", auth: aws })],
    ["gemini", GeminiDriver({ apiKey: KEY })],
    ["vertex", VertexGeminiDriver({ project: "test-project", location: "us-central1" })],
    ["compatible", OpenAiCompatibleDriver({ baseUrl: "http://compatible.test/v1", apiKey: KEY })],
    ["openrouter", OpenRouterDriver({ apiKey: KEY })],
  ] as const)("%s: each attempt is one estimate of its input", async (_name, driver) => {
    const { records, outcome, left } = await asked(over(driver), [empty, empty]);

    expect(outcome).toBeInstanceOf(Error);
    expect(left).toBe(0);
    expect(told(records)).toEqual([FIRST, FIRST]);
  });
});

describe("a chain whose primary's streamed failure opens its breaker", () => {
  const compatible = over(
    OpenAiCompatibleDriver({ baseUrl: "http://compatible.test/v1", apiKey: KEY }),
    true,
  );
  const answer = () => stream([START(), ...textEvents("ok"), ...END()]);

  it("two empty attempts, then the fallback's stream: three records", async () => {
    const { records, outcome } = await asked(compatible, [empty, empty, answer]);

    expect(outcome).toMatchObject({ content: "ok" });
    expect(told(records).slice(0, 2)).toEqual([FIRST, FIRST]);
    expect(records.map((one) => one.provider)).toEqual([
      "chain-first",
      "chain-first",
      "chain-backup",
    ]);
    expect(records[2]?.costSource).toBe("price-table");
  });

  it("an empty attempt, one cut in its text, an empty one of the fallback, its answer: four records", async () => {
    const { records } = await asked(compatible, [empty, cutText, empty, answer]);

    expect(records.map((one) => [one.provider, one.costSource])).toEqual([
      ["chain-first", "estimated"],
      ["chain-first", "estimated"],
      ["chain-backup", "estimated"],
      ["chain-backup", "price-table"],
    ]);
    expect(records.map((one) => one.outputTokens).slice(0, 3)).toEqual([0, 3, 0]);
  });

  it("nobody answers: each of the four attempts is one", async () => {
    const { records, outcome } = await asked(compatible, [empty, empty, empty, empty]);

    expect(outcome).toBeInstanceOf(Error);
    expect(told(records)).toEqual([
      FIRST,
      FIRST,
      ["chain-backup", "estimated", 0],
      ["chain-backup", "estimated", 0],
    ]);
  });
});
