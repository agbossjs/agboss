/**
 * Review 0.1.4 D5: a caller that leaves while a failed call waits for its next attempt — a `Retry-After` of an hour —
 * leaves at once, by its own signal or by the execution's: on every driver, nothing is asked again, no fallback is
 * asked, and the wait leaves neither a timer nor a listener behind.
 */
import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { AwsAuth, AzureAuth } from "../../src/cloud/auth-descriptors.js";
import { LiveEmbeddings, embeddingServiceOf } from "../../src/components/embeddings.js";
import { secret } from "../../src/environments/secret.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRateLimitRepository } from "../../src/infrastructure/rate-limit.repository.js";
import { systemClock } from "../../src/infrastructure/clock.js";
import { createProviderGateway } from "../../src/llm/gateway.js";
import {
  AnthropicDriver,
  AzureOpenAIDriver,
  AzureOpenAIEmbeddingsDriver,
  BedrockDriver,
  BedrockEmbeddingsDriver,
  CircuitBreakerPolicy,
  DecisionsDriver,
  GeminiDriver,
  GeminiEmbeddingsDriver,
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  OpenAiCompatibleEmbeddingsDriver,
  OpenRouterDriver,
  VertexGeminiDriver,
  VertexGeminiEmbeddingsDriver,
} from "../../src/models/index.js";
import type { ChatModelDriver, EmbeddingsModelDriver } from "../../src/models/index.js";
import { runModelCall } from "../../src/models/calls/attempt-runner.js";
import { CircuitBreaker } from "../../src/models/circuit-breaker.js";
import { ModelFailure } from "../../src/models/model-failure.js";
import type { ModelProviderType } from "../../src/models/model-provider.decorator.js";
import { ModelProviderDirectory } from "../../src/models/resolve.js";
import { resilientFetch } from "../../src/models/resilient-fetch.js";
import { RetryPolicy } from "../../src/models/retry-policy.js";
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { transportCarrier } from "../../src/models/transport/transport-carrier.js";
import { modelPricingOf } from "../../src/models/workflow-models.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, seconds, usd, type Milliseconds } from "../../src/units/index.js";
import { testExecutionContext } from "../../src/testing/execution-context.js";
import { testFrame } from "../helpers/frame.js";
import { instanceCalls } from "./gateway.js";

const HOUR = 3_600_000;
const KEY = secret("WAITING_KEY");
const PRICE = { inputPerMillion: usd(1), outputPerMillion: usd(2) };
const retryPolicy = RetryPolicy.exponential({
  maxAttempts: 3,
  initialDelay: seconds(1),
  maxDelay: hours(2),
  jitter: false,
  retryOn: [ModelFailure.ServerError],
});
const common = { timeout: seconds(5), retryPolicy };
const aws = AwsAuth.credentials({ accessKeyId: KEY, secretAccessKey: KEY });
const azure = { endpoint: "https://res.openai.azure.com", auth: AzureAuth.apiKey(KEY) };
const vertex = { project: "test-project", location: "us-central1" };
const compatible = { baseUrl: "http://compatible.test/v1", apiKey: KEY };

@ModelProvider({
  timeout: seconds(5),
  maxStreamDuration: seconds(9),
  name: "waiting-backup",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://backup.test/v1", apiKey: KEY }),
})
class Backup {}

const chatOf = (driver: ChatModelDriver): ModelProviderType => {
  @ModelProvider({
    ...common,
    maxStreamDuration: seconds(9),
    name: "waiting",
    driver,
    fallback: Backup,
  })
  class Chat {}
  return Chat;
};
const embeddingsOf = (driver: EmbeddingsModelDriver, model: string): ModelProviderType => {
  @ModelProvider({
    ...common,
    name: "waiting",
    driver,
    cost: ModelCost.fromPrices({ [model]: PRICE }),
  })
  class Embedding {}
  return Embedding;
};

@ModelProvider({
  ...common,
  name: "waiting",
  driver: DecisionsDriver({ baseUrl: "http://decisions.test/v1" }),
  model: "decide-1",
})
class Decisions {}

/** A virtual clock that knows the waits before a retry (an hour), their signals, and tells of each. */
class WaitClock extends VirtualClock {
  readonly signals: AbortSignal[] = [];
  waiting = 0;
  onWait: () => void = () => undefined;
  onWoken: () => void = () => undefined;

  override async sleep(delay: Milliseconds, signal?: AbortSignal): Promise<void> {
    if (delay < HOUR) return super.sleep(delay, signal);
    if (signal !== undefined) this.signals.push(signal);
    this.waiting += 1;
    const slept = super.sleep(delay, signal);
    this.onWait();
    await slept;
    this.waiting -= 1;
    this.onWoken();
  }
}

type Send = (url: string) => Promise<Response>;
/** One call of a provider: `signal` is its own, where the call takes one. */
type Asked = (clock: VirtualClock, send: Send, signal?: AbortSignal) => Promise<unknown>;

const gatewayOf = (provider: ModelProviderType, clock: VirtualClock, send: Send) => {
  const directory = ModelProviderDirectory.of([provider]);
  const gateway = createProviderGateway(directory, {
    env: { WAITING_KEY: "example-key" },
    calls: instanceCalls(clock),
    clock,
    send: (url) => send(url instanceof Request ? url.url : url.toString()),
  });
  return { directory, gateway };
};
const chat =
  (driver: ChatModelDriver): Asked =>
  (clock, send, signal) =>
    gatewayOf(chatOf(driver), clock, send)
      .gateway.chatModel({
        user: { kind: "judge", judge: "q" },
        settings: { model: "chat-1", modelProvider: "waiting", maxTokens: 100 },
      })
      .invoke("a question", signal === undefined ? {} : { signal });
const embedding =
  (driver: EmbeddingsModelDriver, model = "embed-1"): Asked =>
  (clock, send) => {
    const provider = embeddingsOf(driver, model);
    const { directory, gateway } = gatewayOf(provider, clock, send);
    const service = embeddingServiceOf([provider], gateway, modelPricingOf(directory));
    if (service === undefined) throw new Error("the provider embeds");
    return new LiveEmbeddings("docs", service).embed(model, ["some text"]);
  };
const decision: Asked = (clock, send) =>
  gatewayOf(Decisions, clock, send).gateway.decide({
    caller: "judge:q",
    model: "decide-1",
    modelProvider: "waiting",
    request: { state: "x", questions: { q: { type: "boolean", instructions: "Is it?" } } },
  });

const CHATS: readonly (readonly [string, Asked])[] = [
  ["anthropic", chat(AnthropicDriver({ apiKey: KEY }))],
  ["azure", chat(AzureOpenAIDriver(azure))],
  ["bedrock", chat(BedrockDriver({ region: "us-east-1", auth: aws }))],
  ["gemini", chat(GeminiDriver({ apiKey: KEY }))],
  ["vertex", chat(VertexGeminiDriver(vertex))],
  ["compatible", chat(OpenAiCompatibleDriver(compatible))],
  ["openrouter", chat(OpenRouterDriver({ apiKey: KEY }))],
];
const CALLS: readonly (readonly [string, Asked])[] = [
  ...CHATS,
  ["decisions", decision],
  ["azure embeddings", embedding(AzureOpenAIEmbeddingsDriver(azure))],
  [
    "bedrock embeddings",
    embedding(
      BedrockEmbeddingsDriver({ region: "us-east-1", auth: aws }),
      "amazon.titan-embed-text-v2:0",
    ),
  ],
  ["gemini embeddings", embedding(GeminiEmbeddingsDriver({ apiKey: KEY }))],
  ["vertex embeddings", embedding(VertexGeminiEmbeddingsDriver(vertex))],
  ["compatible embeddings", embedding(OpenAiCompatibleEmbeddingsDriver(compatible))],
];

/** When the caller leaves: as the failed answer arrives, in its wait, or as the wait ends. */
type Moment = "before" | "during" | "at the end of";
const MOMENTS: readonly Moment[] = ["before", "during", "at the end of"];
const LEFT = new Error("the caller left");

/** One call answered by a 503 that asks for an hour, its caller leaving at `moment`. */
async function leaving(ask: Asked, moment: Moment, by: "execution" | "call" = "execution") {
  const clock = new WaitClock();
  const caller = new AbortController();
  const leave = (): void => {
    caller.abort(LEFT);
  };
  const asked: string[] = [];
  const send: Send = (url) => {
    if (url.startsWith("http://metadata.google.internal"))
      return Promise.resolve(Response.json({ access_token: "t", expires_in: 360_000 }));
    asked.push(url);
    if (moment === "before") leave();
    return Promise.resolve(
      new Response("busy", { status: 503, headers: { "retry-after": "3600" } }),
    );
  };
  if (moment === "during") clock.onWait = leave;
  if (moment === "at the end of") {
    clock.onWait = () => void clock.advance(hours(1));
    clock.onWoken = leave;
  }
  const frame = { ...testFrame(), services: { reportUsage: () => undefined } };
  const execution = { ...frame.execution, signal: caller.signal };
  const failure: unknown = await runInFrame(
    by === "execution" ? { ...frame, execution } : frame,
    () => ask(clock, send, by === "call" ? caller.signal : undefined),
  ).catch((error: unknown) => error);
  return { clock, asked, failure };
}

function expectLeft({ clock, asked, failure }: Awaited<ReturnType<typeof leaving>>): void {
  expect(failure).toBeInstanceOf(Error);
  expect(asked).toHaveLength(1); // nothing again, and no fallback
  expect(clock.waiting).toBe(0);
  for (const signal of clock.signals) expect(getEventListeners(signal, "abort")).toEqual([]);
}

describe.each(MOMENTS)(
  "review 0.1.4 D5: a caller that leaves %s the wait before a retry",
  (moment) => {
    it.each(CALLS)("%s: the execution's signal ends the call", async (_name, ask) => {
      expectLeft(await leaving(ask, moment));
    });

    it.each(CHATS)("%s: the call's own signal ends it", async (_name, ask) => {
      expectLeft(await leaving(ask, moment, "call"));
    });

    it("a transport's complete(): the call fails with what it was aborted with", async () => {
      const transport: Asked = (clock, send, signal) => {
        const complete = async (): Promise<never> => {
          await Promise.resolve(); // an SDK readies its request first
          const { status } = await send("http://transport.test");
          throw new ModelProviderFailureError({
            failure: ModelFailure.ServerError,
            retryAfter: hours(1),
            cause: status,
          });
        };
        const limits = { provider: "t", ...common, maxStreamDuration: seconds(9), clock };
        return runModelCall(limits, transportCarrier(complete, {} as never, signal, "t"), signal);
      };

      const left = await leaving(transport, moment, "call");

      expectLeft(left);
      // a call that fails as its caller leaves is not to be made again: there is no wait
      expect(left.clock.signals).toHaveLength(moment === "before" ? 0 : 1);
      if (moment !== "before") expect(left.failure).toBe(LEFT);
    });
  },
);

describe("review 0.1.4 D5: what the breaker hears of a call that is left in its wait", () => {
  const POLICY = CircuitBreakerPolicy.fixed({
    failureThreshold: 1,
    failureWindow: hours(4),
    openDuration: seconds(60),
  });

  /** Calls of one provider under one breaker, each answered by the next of `replies`; `leave` cancels the call in its wait. */
  function guarded(replies: readonly number[]) {
    const clock = new WaitClock();
    const left = [...replies];
    const rateLimits = new InMemoryRateLimitRepository(
      clock,
      testExecutionContext().application,
      new InMemoryDatabase(),
    );
    const breaker = new CircuitBreaker("t", POLICY, { rateLimits, clock });
    const recordFailure = vi.spyOn(breaker, "recordFailure");
    const options = { provider: "t", ...common, maxStreamDuration: seconds(9), clock, breaker };
    const send = resilientFetch(options, () => {
      const headers = { "retry-after": "3600" };
      return Promise.resolve(new Response("{}", { status: left.shift() ?? 500, headers }));
    });
    const call = (isLeft: boolean): Promise<unknown> => {
      const caller = new AbortController();
      clock.onWait = () => {
        if (isLeft) caller.abort(LEFT);
        else void clock.advance(hours(1));
      };
      return send("http://t.test/x", { signal: caller.signal }).catch((error: unknown) => error);
    };
    return { clock, breaker, recordFailure, call };
  }

  it("the provider's failure, once: it opens at its threshold", async () => {
    const { breaker, recordFailure, call } = guarded([503]);

    expect(await call(true)).toBe(LEFT);

    expect(recordFailure).toHaveBeenCalledTimes(1);
    expect(await breaker.state()).toBe("open");
  });

  it("a half-open breaker's probe opens it again", async () => {
    const { clock, breaker, call } = guarded([503, 503]);
    await call(true);
    await clock.advance(seconds(61));
    expect(await breaker.state()).toBe("half-open");

    expect(await call(true)).toBe(LEFT);

    expect(await breaker.state()).toBe("open");
  });

  it("nothing of an attempt that is made again and answered", async () => {
    const { breaker, recordFailure, call } = guarded([503, 503, 200]);

    expect(await call(false)).toMatchObject({ status: 200 });

    expect(recordFailure).not.toHaveBeenCalled();
    expect(await breaker.state()).toBe("closed");
  });

  it("a store that is down does not hide the cancel", async () => {
    const { recordFailure, call } = guarded([503]);
    recordFailure.mockRejectedValue(new Error("the store is down"));

    expect(await call(true)).toBe(LEFT);
  });
});

describe("review 0.1.4 D5: the system's clock", () => {
  it("a wait that is left keeps no timer and no listener", async () => {
    const caller = new AbortController();
    const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout");
    const before = timers().length;

    const slept = systemClock.sleep(hours(1), caller.signal);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(1);
    caller.abort(LEFT);
    await slept;

    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    expect(timers().length).toBeLessThanOrEqual(before);
  });
});
