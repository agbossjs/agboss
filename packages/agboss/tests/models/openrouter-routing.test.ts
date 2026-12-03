import { TestDecisionsProvider } from "./providers.fixture.js";
import { usd } from "../../src/units/index.js";
/**
 * #395 PR 6 (S8): OpenRouter's host routing — camelCase in TypeScript (`allowFallbacks`,
 * `quantizations: [Quantization.Bf16]`), snake_case only in the body sent; `UsageRecord.servedBy`
 * from the host OpenRouter names; `agboss check --models` checks the pinned hosts and
 * quantizations against each served model's endpoints (`[model.no-matching-endpoint]`). No network:
 * every answer is a stub.
 */
import { describe, expect, it } from "vitest";
import { recordUsage } from "../../src/finops/usage.js";
import { checkModelUses } from "../../src/models/check.js";
import {
  CachedPart,
  CacheRetention,
  ModelCost,
  ModelProvider,
  OpenRouterDriver,
  PromptCaching,
  ProviderSort,
  Quantization,
  Reasoning,
  RetryPolicy,
} from "../../src/models/index.js";
import { ModelProviderDirectory } from "../../src/models/resolve.js";
import { routingProblemsOf, type ModelEndpoint } from "../../src/models/openrouter-routing.js";
import { servedByFetch } from "../../src/models/served-by.js";
import type { ProviderFetch } from "../../src/models/resilient-fetch.js";
import { ModelKind } from "../../src/models/model-kind.js";
import { modelUsesOf } from "../../src/models/uses.js";
import { minutes, seconds } from "../../src/units/index.js";
import type { AgentsConfigOf } from "../../src/config/types.js";
import { completion, KIMI_ENTRY, providerStub } from "./stub.js";
import { createProviderGateway } from "../../src/llm/gateway.js";
import { ENV, instanceCalls } from "./gateway.js";
import { handlerOf } from "./driver-handler.js";
import { secret } from "../../src/environments/secret.js";
import { CircuitBreakerPolicy } from "../../src/models/circuit-breaker-policy.js";

/** An OpenRouter provider pinned to Fireworks at bf16, without fallbacks. */
@ModelProvider({
  name: "pinned-openrouter-model-provider",
  description: "OpenRouter, one host at one precision",
  driver: OpenRouterDriver({
    baseUrl: "http://openrouter.test/api/v1",
    apiKey: secret("OPENROUTER_API_KEY"),
    routing: {
      only: ["fireworks"],
      ignore: ["together"],
      quantizations: [Quantization.Bf16],
      allowFallbacks: false,
      sort: ProviderSort.Throughput,
    },
  }),
  timeout: minutes(2),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  reasoning: Reasoning.modelDecides(),
  promptCaching: PromptCaching.on({
    retention: CacheRetention.FiveMinutes,
    cachedParts: [CachedPart.SystemPrompt],
  }),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 3,
    failureWindow: minutes(1),
    openDuration: seconds(30),
  }),
})
class PinnedOpenRouterProvider {}

const FIREWORKS_BF16: ModelEndpoint = {
  host: "Fireworks",
  slug: "fireworks",
  quantization: "bf16",
};
const TOGETHER_FP8: ModelEndpoint = { host: "Together", slug: "together", quantization: "fp8" };

describe("the routing on the wire: camelCase in, snake_case out", () => {
  it("allowFallbacks becomes allow_fallbacks; every other field as it is", () => {
    const plan = handlerOf(PinnedOpenRouterProvider).wirePlanOf({
      settings: {
        model: "moonshotai/kimi-k2.6",
        modelProvider: "pinned-openrouter-model-provider",
        temperature: 0,
        maxTokens: 10,
      },
      reasoning: Reasoning.modelDecides(),
      promptCaching: PromptCaching.off(),
    });

    expect(plan.fields.provider).toEqual({
      only: ["fireworks"],
      ignore: ["together"],
      quantizations: ["bf16"],
      allow_fallbacks: false,
      sort: "throughput",
    });
  });
});

describe("UsageRecord.servedBy: the host that served the call", () => {
  const answered =
    (body: unknown, type: string): ProviderFetch =>
    () =>
      Promise.resolve(
        new Response(typeof body === "string" ? body : JSON.stringify(body), {
          headers: { "content-type": type },
        }),
      );

  it("a JSON answer: its provider copied into its usage, read by recordUsage", async () => {
    const reply = { ...(completion("ok", 0.001).body as object), provider: "Fireworks" };
    const response = await servedByFetch(answered(reply, "application/json"))("http://x");
    const { usage } = (await response.json()) as { usage: Record<string, unknown> };

    const record = recordUsage(
      "agent:scout",
      { model: "moonshotai/kimi-k2.6" },
      {
        response_metadata: { usage },
      },
    );

    expect(record).toMatchObject({ servedBy: "Fireworks", costUsd: usd(0.001), costSource: "api" });
  });

  it("through the provider's chat model: the call's usage record names its host", async () => {
    const stub = providerStub([
      { body: { ...(completion("ok", 0.001).body as object), provider: "Fireworks" } },
    ]);
    const gateway = createProviderGateway(
      ModelProviderDirectory.of([PinnedOpenRouterProvider, TestDecisionsProvider]),
      { env: ENV, calls: instanceCalls(), send: stub.fetch },
    );
    const settings = {
      model: "moonshotai/kimi-k2.6",
      modelProvider: "pinned-openrouter-model-provider",
      temperature: 0,
      maxTokens: 10,
    };

    const message = await gateway
      .chatModel({ user: { kind: "agent", agent: "scout" }, settings })
      .invoke("hi");

    expect(recordUsage("agent:scout", settings, message)).toMatchObject({
      servedBy: "Fireworks",
      costUsd: usd(0.001),
    });
    expect(stub.requests.at(-1)?.body).toMatchObject({
      provider: { only: ["fireworks"], allow_fallbacks: false, quantizations: ["bf16"] },
    });
  });

  it("a streamed answer: the chunk with usage carries the host", async () => {
    const chunks = [
      `data: ${JSON.stringify({ provider: "Fireworks", choices: [{ delta: { content: "o" } }] })}`,
      `data: ${JSON.stringify({ provider: "Fireworks", choices: [], usage: { cost: 0.002 } })}`,
      "data: [DONE]",
      "",
    ].join("\n\n");
    const response = await servedByFetch(answered(chunks, "text/event-stream"))("http://x");
    const text = await response.text();

    expect(text).toContain('"usage":{"cost":0.002,"agboss_served_by":"Fireworks"}');
    expect(text).toContain("data: [DONE]");
  });

  it("a streamed chunk cut over two data lines (#1329): the host is copied into its usage as for one line", async () => {
    const chunks =
      'data: {"provider": "Fireworks",\r\ndata: "choices": [], "usage": {"cost": 0.002}}\r\n\r\n' +
      "data: [DONE]\r\n\r\n";
    const response = await servedByFetch(answered(chunks, "text/event-stream"))("http://x");

    expect(await response.text()).toBe(
      'data: {"provider":"Fireworks","choices":[],"usage":{"cost":0.002,"agboss_served_by":"Fireworks"}}\n\n' +
        "data: [DONE]\r\n\r\n",
    );
  });

  it("a last streamed event cut mid-JSON with no blank line names no host: it passes as it came", async () => {
    const cut = 'data: {"provider": "Fireworks",\ndata: "choices": [], "usage": {"cost": 0.0';
    const response = await servedByFetch(answered(cut, "text/event-stream"))("http://x");

    expect(await response.text()).toBe(cut);
  });

  it("a last streamed event whole but for its blank line carries the host", async () => {
    const whole = 'data: {"provider": "Fireworks",\ndata: "choices": [], "usage": {"cost": 0.002}}';
    const response = await servedByFetch(answered(whole, "text/event-stream"))("http://x");

    expect(await response.text()).toBe(
      'data: {"provider":"Fireworks","choices":[],"usage":{"cost":0.002,"agboss_served_by":"Fireworks"}}',
    );
  });

  /** The answer of `body` as `type` through the fetch: its response and its text. */
  const served = async (body: string | null, type: string | null, init: ResponseInit = {}) => {
    const headers = new Headers(init.headers);
    if (type !== null) headers.set("content-type", type);
    // bytes, not a string: a string body gives the response a `text/plain` type of its own
    const bytes = body === null ? null : new TextEncoder().encode(body);
    const send: ProviderFetch = () => Promise.resolve(new Response(bytes, { ...init, headers }));
    const response = await servedByFetch(send)("http://x");
    return { response, text: await response.text() };
  };

  describe("#1329: what names no host, or has no usage to carry it, is the bytes it came as", () => {
    const withUsage = '{"provider": "Fireworks", "usage": {"cost": 1}}';
    it.each([
      ["a completion with a host and no usage", '{"provider": "Fireworks", "choices": []}'],
      ["a completion with a usage and no host", '{"choices": [], "usage": {"cost": 1}}'],
      ["a usage that is no object", '{"provider": "Fireworks", "usage": null}'],
      ["a host that is no text", '{"provider": 5, "usage": {"cost": 1}}'],
      ["an empty host", '{"provider": "", "usage": {"cost": 1}}'],
      ["a null", "null"],
      ["a list", '[{"provider": "Fireworks", "usage": {}}]'],
      ["a text", '"Fireworks"'],
      ["no JSON", '{"provider": "Fireworks", "usage": '],
    ])("%s, as a JSON answer and as a streamed event", async (_name, body) => {
      const plain = await served(body, "application/json");
      const streamed = await served(`data: ${body}\n\n`, "text/event-stream");

      expect(plain.text).toBe(body);
      expect(streamed.text).toBe(`data: ${body}\n\n`);
    });

    it("a streamed [DONE], an empty event and a comment pass as they came", async () => {
      const body = ": hi\n\ndata:\n\ndata: [DONE]\n\n";

      expect((await served(body, "text/event-stream")).text).toBe(body);
    });

    it("an empty host on a chunk keeps the host an earlier chunk named", async () => {
      const { text } = await served(
        'data: {"provider": "Fireworks", "choices": []}\n\ndata: {"provider": "", "usage": {"cost": 1}}\n\n',
        "text/event-stream",
      );

      expect(text).toContain('"usage":{"cost":1,"agboss_served_by":"Fireworks"}');
    });

    it("a host that is no text names none: an earlier chunk's stays", async () => {
      const { text } = await served(
        'data: {"provider": "Fireworks"}\n\ndata: {"provider": 5, "usage": {"cost": 1}}\n\n',
        "text/event-stream",
      );

      expect(text).toContain('"agboss_served_by":"Fireworks"');
    });

    it("a streamed payload with blanks around it is read", async () => {
      const { text } = await served(`data:   ${withUsage}  \n\n`, "text/event-stream");

      expect(text).toContain('"agboss_served_by":"Fireworks"');
    });
  });

  describe("#1329: which answers are read at all", () => {
    const body = '{"provider": "Fireworks", "usage": {"cost": 1}}';

    it("an error, an answer of no type and an answer that is no JSON nor events are as they came", async () => {
      const headers = { "content-length": String(body.length) };
      const error = await served(body, "application/json", { status: 500, headers });
      const untyped = await served(body, null, { headers });
      const text = await served(body, "text/plain", { headers });

      for (const answer of [error, untyped, text]) {
        expect(answer.text).toBe(body);
        expect(answer.response.headers.get("content-length")).toBe(String(body.length));
      }
    });

    it("an answer without a body is as it came", async () => {
      const { response } = await served(null, "application/json", { status: 204 });

      expect(response.body).toBeNull();
      expect(response.status).toBe(204);
    });

    it("a JSON answer that is read has no length nor encoding of the old body, keeps its status", async () => {
      const { response, text } = await served(body, "application/json", {
        status: 200,
        statusText: "Fine",
        headers: { "content-length": "9", "content-encoding": "gzip", "x-id": "r" },
      });

      expect(text).toContain('"agboss_served_by":"Fireworks"');
      expect(response.headers.get("content-length")).toBeNull();
      expect(response.headers.get("content-encoding")).toBeNull();
      expect(response.headers.get("x-id")).toBe("r");
      expect(response.statusText).toBe("Fine");
    });
  });

  it("an answer that names no host, or an error, is left as it is", async () => {
    const plain = await servedByFetch(answered(completion("ok", 0.001).body, "application/json"))(
      "http://x",
    );
    const failed = await servedByFetch(() => Promise.resolve(new Response("{}", { status: 429 })))(
      "http://x",
    );
    const { usage } = (await plain.json()) as { usage: Record<string, unknown> };

    const record = recordUsage("agent:scout", { model: "m" }, { response_metadata: { usage } });

    expect(record.servedBy).toBeUndefined();
    expect(failed.status).toBe(429);
  });
});

describe("routingProblemsOf: pinned hosts and quantizations against the endpoints", () => {
  const routing = { only: ["fireworks"], quantizations: [Quantization.Bf16] };

  it("a pinned host that serves the model at a pinned precision: no problem", () => {
    expect(routingProblemsOf(routing, [FIREWORKS_BF16, TOGETHER_FP8])).toEqual([]);
  });

  it("a pinned host that does not serve it; no allowed host at the precision", () => {
    expect(routingProblemsOf(routing, [TOGETHER_FP8])).toEqual([
      { value: "provider.only: fireworks", supported: "endpoints: together (fp8)" },
      { value: "provider.quantizations: bf16", supported: "endpoints: together (fp8)" },
    ]);
  });

  it("an ignored host does not count for a quantization", () => {
    const ignoring = { ignore: ["fireworks"], quantizations: [Quantization.Bf16] };

    expect(routingProblemsOf(ignoring, [FIREWORKS_BF16, TOGETHER_FP8])).toEqual([
      {
        value: "provider.quantizations: bf16",
        supported: "endpoints: fireworks (bf16), together (fp8)",
      },
    ]);
  });
});

describe("agboss check --models: [model.no-matching-endpoint]", () => {
  const config: AgentsConfigOf<string> = {
    name: "pinned",
    version: "1",
    defaults: {
      models: { temperature: 0, maxTokens: 1000 },
      router: {
        kind: "jev",
        model: "typesafe/jev-1.13",
        modelProvider: "decisions-model-provider",
      },
      tools: { maxToolCalls: 1 },
      uncompactedTurns: 1,
    },
    agents: {
      scout: {
        model: "moonshotai/kimi-k2.6",
        modelProvider: "pinned-openrouter-model-provider",
        description: "s",
      },
    },
  };
  const uses = modelUsesOf(
    config,
    [],
    {},
    new Map([["decisions-model-provider", ModelKind.Decisions]]),
  );

  /** OpenRouter's model list and the model's endpoints, the URLs asked kept. */
  const openRouter = (endpoints: readonly Record<string, unknown>[]) => {
    const asked: string[] = [];
    const send: ProviderFetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      asked.push(url);
      if (url.endsWith("/models")) return Promise.resolve(Response.json({ data: [KIMI_ENTRY] }));
      return Promise.resolve(Response.json({ data: { id: "moonshotai/kimi-k2.6", endpoints } }));
    };
    return { send, asked };
  };

  it("a pinned host the model is not served by is reported, naming the endpoints", async () => {
    const { send, asked } = openRouter([
      { provider_name: "Together", tag: "together/fp8", quantization: "fp8" },
    ]);

    const problems = await checkModelUses(
      uses,
      ModelProviderDirectory.of([PinnedOpenRouterProvider, TestDecisionsProvider]),
      { env: {}, send, endpoints: true },
    );

    expect(problems).toEqual([
      {
        code: "model.no-matching-endpoint",
        key: "agents.scout",
        value: "provider.only: fireworks",
        model: "moonshotai/kimi-k2.6",
        supported: "pinned-openrouter-model-provider: endpoints: together (fp8)",
      },
      expect.objectContaining({ value: "provider.quantizations: bf16" }),
    ]);
    expect(asked).toContain("http://openrouter.test/api/v1/models/moonshotai/kimi-k2.6/endpoints");
  });

  it("served as pinned: nothing; at startup (no endpoints option) the endpoints are not asked", async () => {
    const served = openRouter([
      { provider_name: "Fireworks", tag: "fireworks/bf16", quantization: "bf16" },
    ]);
    const atStartup = openRouter([]);
    const directory = () =>
      ModelProviderDirectory.of([PinnedOpenRouterProvider, TestDecisionsProvider]);

    expect(
      await checkModelUses(uses, directory(), { env: {}, send: served.send, endpoints: true }),
    ).toEqual([]);
    expect(await checkModelUses(uses, directory(), { env: {}, send: atStartup.send })).toEqual([]);
    expect(atStartup.asked.some((url) => url.endsWith("/endpoints"))).toBe(false);
  });
});
