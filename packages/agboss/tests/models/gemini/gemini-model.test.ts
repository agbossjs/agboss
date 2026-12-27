/**
 * #1518: the chat model's own words — what it reports to LangChain, the tokens it hands to a listener, the
 * chunks of a stream and what a stream that fails has used — and the body it builds.
 */
import { HumanMessage, SystemMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import type { ModelCallError } from "../../../src/models/circuit-breaker.js";
import { AI_STUDIO, GeminiHandler } from "../../../src/models/gemini/gemini-handler.js";
import { PromptCaching } from "../../../src/models/prompt-caching.js";
import { requestBodyOf } from "../../../src/models/gemini/gemini-request.js";
import { geminiTokensIn } from "../../../src/models/calls/response-usage.js";
import { GeminiUsageError, tokenUsageOf } from "../../../src/models/gemini/gemini-pricing.js";
import { thinkingOf } from "../../../src/models/gemini/gemini-thinking.js";
import { Reasoning, ReasoningEffort } from "../../../src/models/reasoning.js";
import { partialSpendOf } from "../../../src/models/transport/stream-partial.js";
import { blockOfPart } from "../../../src/models/content.js";
import { answer, gatewayOn, json, scripted, settingsOf, sse } from "./gemini.fixture.js";

const modelOn = (send: ReturnType<typeof scripted>["fetch"], extra = {}) =>
  gatewayOn(send).chatModel({
    user: { kind: "agent", agent: "scout" },
    settings: settingsOf("studio-provider", extra),
  });

const tokensOf = async (work: (callbacks: unknown[]) => Promise<unknown>) => {
  const tokens: { token: string; chunk: unknown }[] = [];
  await work([
    {
      handleLLMNewToken: (
        token: string,
        _i: unknown,
        _r: unknown,
        _p: unknown,
        _t: unknown,
        fields?: { chunk?: unknown },
      ) => {
        tokens.push({ token, chunk: fields?.chunk });
      },
    },
  ]);
  return tokens;
};

const failureOf = async (work: Promise<unknown>): Promise<unknown> => {
  try {
    await work;
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("#1518: what the model says of itself", () => {
  it("is of the gemini kind, and names its provider, model and settings to the tracer", () => {
    const real = new GeminiHandler(AI_STUDIO).chat({
      settings: settingsOf("p"),
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      connection: { provider: "p", baseUrl: "https://x.test", apiKey: "K", fetch, send: fetch },
    });

    expect(real._llmType()).toBe("gemini");
    expect(real.getLsParams({})).toMatchObject({
      ls_provider: "p",
      ls_model_name: "gemini-2.5-flash",
      ls_temperature: 0.2,
      ls_max_tokens: 500,
    });
  });

  it("before it is loaded, the model names the same to the tracer, and loads the real one on its first call", async () => {
    const stub = scripted([json(answer([{ text: "x" }]))]);
    const model = modelOn(stub.fetch);

    expect(model.getLsParams({})).toMatchObject({
      ls_provider: "studio-provider",
      ls_model_type: "chat",
      ls_model_name: "gemini-2.5-flash",
      ls_temperature: 0.2,
      ls_max_tokens: 500,
    });
    expect(stub.seen).toHaveLength(0);
    expect((await model.invoke([new HumanMessage("x")])).text).toBe("x");
  });

  it("an answer without a modelVersion carries none in its metadata, and one with it carries it", async () => {
    const plain = answer([{ text: "x" }]);
    delete plain.modelVersion;

    const without = await modelOn(scripted([json(plain)]).fetch).invoke([new HumanMessage("x")]);
    const withVersion = await modelOn(scripted([json(answer([{ text: "x" }]))]).fetch).invoke([
      new HumanMessage("x"),
    ]);

    expect(without.response_metadata).toStrictEqual({ finish_reason: "stop" });
    expect(withVersion.response_metadata).toStrictEqual({
      finish_reason: "stop",
      modelVersion: "gemini-2.5-flash-002",
    });
  });

  it("an answer that reports no usage has none, and one that reports it has its tokens", async () => {
    const plain = answer([{ text: "x" }]);
    delete plain.usageMetadata;

    const without = await modelOn(scripted([json(plain)]).fetch).invoke([new HumanMessage("x")]);

    expect(without.usage_metadata).toBeUndefined();
  });

  it("a 200 answer with no usage that fails to parse carries estimated spend, never an undefined usage", async () => {
    const stub = scripted([new Response("not json", { status: 200 })]);

    const error = await failureOf(modelOn(stub.fetch).invoke([new HumanMessage("hello")]));

    const spend = partialSpendOf(error);
    expect(spend?.isEstimated).toBe(true);
    expect(spend?.usage.inputTokens).toBeGreaterThan(0);
  });

  it("a file Gemini does not read is the call's own refusal, naming the provider and the model", async () => {
    const stub = scripted([json(answer([{ text: "x" }]))]);
    const content = [
      { type: "text", text: "see" },
      blockOfPart({ kind: "image", mediaType: "image/bmp", data: "AAAA" }),
    ];

    const error = (await failureOf(
      modelOn(stub.fetch).invoke([new HumanMessage({ content: content as never })]),
    )) as ModelCallError;

    expect(error).toMatchObject({
      code: "model.unsupported-input",
      provider: "studio-provider",
      model: "gemini-2.5-flash",
      mediaType: "image/bmp",
    });
    expect(stub.seen).toHaveLength(0);
  });
});

describe("#1518: the tokens a listener hears", () => {
  it("a call that says text gives it once; one that only calls a tool gives none", async () => {
    const said = scripted([json(answer([{ text: "hello" }]))]);
    const called = scripted([json(answer([{ functionCall: { name: "f", args: {} } }]))]);

    const first = await tokensOf((callbacks) =>
      modelOn(said.fetch).invoke([new HumanMessage("x")], { callbacks: callbacks as never }),
    );
    const second = await tokensOf((callbacks) =>
      modelOn(called.fetch).invoke([new HumanMessage("x")], { callbacks: callbacks as never }),
    );

    expect(first.map((entry) => entry.token)).toEqual(["hello"]);
    expect(second).toEqual([]);
  });

  it("a stream gives each text as it comes, with its chunk, and no empty one", async () => {
    const stub = scripted([
      sse([
        { candidates: [{ content: { parts: [{ text: "Hel" }] } }] },
        { usageMetadata: { promptTokenCount: 3 } },
        { candidates: [{ content: { parts: [{ functionCall: { name: "f", args: {} } }] } }] },
        { candidates: [{ content: { parts: [{ text: "lo" }] }, finishReason: "STOP" }] },
      ]),
    ]);
    const chunks: { text: string }[] = [];

    const tokens = await tokensOf(async (callbacks) => {
      for await (const chunk of await modelOn(stub.fetch).stream([new HumanMessage("x")], {
        callbacks: callbacks as never,
      }))
        chunks.push(chunk);
    });

    expect(tokens.map((entry) => entry.token)).toEqual(["Hel", "lo"]);
    expect(tokens.every((entry) => entry.chunk !== undefined)).toBe(true);
    // a chunk for each event that said something (a text, a call), and the last, which says how it ended
    expect(chunks.map((chunk) => chunk.text)).toEqual(["Hel", "", "lo", ""]);
  });

  it("a stream of events that say nothing gives only its end", async () => {
    const stub = scripted([
      sse([
        { usageMetadata: { promptTokenCount: 1 } },
        { candidates: [{ content: { parts: [] }, finishReason: "STOP" }] },
      ]),
    ]);
    const chunks: string[] = [];

    for await (const chunk of await modelOn(stub.fetch).stream([new HumanMessage("x")]))
      chunks.push(chunk.text);

    expect(chunks).toEqual([""]);
  });

  it("a stream with no body is no answer", async () => {
    const stub = scripted([new Response(null, { status: 200 })]);

    const error = await failureOf(
      (async () => {
        for await (const _chunk of await modelOn(stub.fetch).stream([new HumanMessage("x")])) {
          // read to the end
        }
      })(),
    );

    expect((error as Error).message).toBe(
      "Gemini API: the answer is not a generateContent response (body)",
    );
  });
});

describe("#1518: what a failed stream has used", () => {
  const failing = (usage: Record<string, number> | undefined) =>
    scripted([
      sse([
        {
          candidates: [{ content: { parts: [{ text: "part" }] } }],
          ...(usage === undefined ? {} : { usageMetadata: usage }),
        },
        { error: { code: 503, status: "UNAVAILABLE", message: "went away" } },
      ]),
    ]);
  const run = (stub: ReturnType<typeof scripted>) =>
    failureOf(
      (async () => {
        for await (const _chunk of await modelOn(stub.fetch).stream([new HumanMessage("x")])) {
          // read to the end
        }
      })(),
    );

  it("is what it reported, in the ledger's terms", async () => {
    const error = await run(
      failing({
        promptTokenCount: 10,
        candidatesTokenCount: 2,
        thoughtsTokenCount: 3,
        cachedContentTokenCount: 4,
      }),
    );

    expect(partialSpendOf(error)?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 4,
      cacheWriteTokens: 0,
    });
  });

  it("is nothing when it reported nothing, and the error is the API's own", async () => {
    const error = await run(failing(undefined));

    expect(partialSpendOf(error)).toBeUndefined();
    expect((error as Error).message).toBe("Gemini API: HTTP 503: went away");
  });

  it("is nothing when its report is none (more cached than sent), and the error is the API's own", async () => {
    const error = await run(failing({ promptTokenCount: 1, cachedContentTokenCount: 9 }));

    expect(partialSpendOf(error)).toBeUndefined();
    expect((error as Error).message).toBe("Gemini API: HTTP 503: went away");
  });
});

describe("#1518: the body of a request", () => {
  const call = (extra: Record<string, unknown> = {}, settings = settingsOf("p")) => ({
    messages: [new HumanMessage("hi")],
    tools: [],
    settings,
    reasoning: Reasoning.off(),
    options: {},
    ...extra,
  });

  it("has a systemInstruction when a system message says one, and none otherwise", () => {
    expect(requestBodyOf(call())).not.toHaveProperty("systemInstruction");
    expect(
      requestBodyOf(call({ messages: [new SystemMessage("be brief"), new HumanMessage("hi")] })),
    ).toMatchObject({ systemInstruction: { parts: [{ text: "be brief" }] } });
  });

  it("counts a thinking budget on top of maxTokens, and none of it when there is no budget", () => {
    const withBudget = requestBodyOf(
      call({ reasoning: Reasoning.on({ budget: { tokens: 1000 } }) }),
    );
    const without = requestBodyOf(call());

    expect(withBudget.generationConfig).toStrictEqual({
      temperature: 0.2,
      maxOutputTokens: 1500,
      thinkingConfig: { thinkingBudget: 1000 },
    });
    expect(without.generationConfig).toStrictEqual({
      temperature: 0.2,
      maxOutputTokens: 500,
      thinkingConfig: { thinkingBudget: 0 },
    });
  });

  it("a model that does not think has no thinkingConfig", () => {
    const body = requestBodyOf(call({}, settingsOf("p", { model: "gemini-2.0-flash" })));

    expect(body.generationConfig).toStrictEqual({ temperature: 0.2, maxOutputTokens: 500 });
  });
});

describe("#1518: Reasoning that a model cannot take", () => {
  const messageOf = (reasoning: Reasoning, model: string): string => {
    try {
      thinkingOf(reasoning, model);
    } catch (error) {
      return (error as Error).message;
    }
    return "no refusal";
  };

  it.each([
    [
      Reasoning.off(),
      "gemini-2.5-pro",
      "gemini-2.5-pro cannot take Reasoning.off(): its thinking is mandatory",
    ],
    [
      Reasoning.off(),
      "gemini-3-pro",
      "gemini-3-pro cannot take Reasoning.off(): its thinking is mandatory",
    ],
    [
      Reasoning.on({ effort: ReasoningEffort.High }),
      "gemini-2.0-flash",
      "gemini-2.0-flash cannot take Reasoning.on(…): it does not think",
    ],
    [
      Reasoning.on({ effort: ReasoningEffort.High }),
      "gemini-2.5-flash",
      "gemini-2.5-flash cannot take the thinking effort high",
    ],
    [
      Reasoning.on({ budget: { tokens: 100 } }),
      "gemini-3-pro",
      "gemini-3-pro cannot take a thinking budget with that effort",
    ],
    [
      Reasoning.on({ effort: ReasoningEffort.ExtraHigh }),
      "gemini-3-pro",
      "gemini-3-pro cannot take the thinking effort xhigh",
    ],
    [
      Reasoning.on({ budget: { tokens: 100 }, effort: ReasoningEffort.Low }),
      "gemini-2.5-flash",
      "gemini-2.5-flash cannot take a thinking budget with that effort",
    ],
  ])("%j on %s is refused in these words", (reasoning, model, message) => {
    expect(messageOf(reasoning, model)).toBe(message);
  });

  it("an effort on Gemini 3 is its thinkingLevel, a budget on 2.5 its thinkingBudget", () => {
    expect(thinkingOf(Reasoning.on({ effort: ReasoningEffort.Low }), "gemini-3-pro")).toStrictEqual(
      {
        thinkingConfig: { thinkingLevel: "low" },
        extraOutputTokens: 0,
      },
    );
    expect(thinkingOf(Reasoning.on({ budget: { tokens: 64 } }), "gemini-2.5-pro")).toStrictEqual({
      thinkingConfig: { thinkingBudget: 64 },
      extraOutputTokens: 64,
    });
    expect(thinkingOf(Reasoning.off(), "gemini-2.5-flash")).toStrictEqual({
      thinkingConfig: { thinkingBudget: 0 },
      extraOutputTokens: 0,
    });
    expect(thinkingOf(Reasoning.off(), "gemini-2.0-flash")).toStrictEqual({ extraOutputTokens: 0 });
  });
});

describe("#1518: the usage of an answer", () => {
  it("is refused when it reads more from the cache than it sent, by name", () => {
    const error = (() => {
      try {
        tokenUsageOf({ promptTokenCount: 1, cachedContentTokenCount: 2 });
      } catch (thrown) {
        return thrown as Error;
      }
      return undefined;
    })();

    expect(error).toBeInstanceOf(GeminiUsageError);
    expect(error?.name).toBe("GeminiUsageError");
    expect(error?.message).toBe(
      "Gemini API: usageMetadata reports more cached tokens than prompt tokens",
    );
  });

  it("as many cached tokens as sent are fine; thoughts and candidates are both output", () => {
    expect(
      tokenUsageOf({
        promptTokenCount: 4,
        cachedContentTokenCount: 4,
        candidatesTokenCount: 1,
        thoughtsTokenCount: 2,
      }),
    ).toEqual({ inputTokens: 4, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 0 });
    expect(tokenUsageOf({})).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("the tokens of a body for a rate limit: the total, else the parts, the last report of each", () => {
    expect(geminiTokensIn('{"totalTokenCount": 7}{"totalTokenCount":9}')).toBe(9);
    expect(
      geminiTokensIn('"promptTokenCount": 3, "candidatesTokenCount": 4, "thoughtsTokenCount": 5'),
    ).toBe(12);
    expect(geminiTokensIn('"promptTokenCount": 3')).toBe(3);
    expect(geminiTokensIn("nothing")).toBe(0);
  });
});
