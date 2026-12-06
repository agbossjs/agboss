/**
 * #1298 (#1249, #1311a): the usage a transport's `complete()` answers and its `stream()`'s `result` settles with
 * is checked as the project's code — finite, non-negative whole tokens, and a `cost` that is a finite
 * non-negative amount when given — before the breaker is told or the answer used. A refusal is the project's bug
 * (`ConfigError.ModelProvider` naming `complete(request)` or `stream(request)`): the breaker is told nothing, the
 * rate-limit room the call held is released, and nothing but the shape is in the message.
 */
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import type { ModelProviderRequest, ModelProviderStream } from "../../../src/models/index.js";
import { PromptCaching } from "../../../src/models/prompt-caching.js";
import { Reasoning } from "../../../src/models/reasoning.js";
import { aiMessageOf } from "../../../src/models/transport/messages.js";
import { transportStreamCarrier } from "../../../src/models/transport/transport-stream.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, seconds, usd } from "../../../src/units/index.js";

const SECRET = "secret model text";
const USAGE = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };

const REQUEST: Omit<ModelProviderRequest, "signal"> = {
  model: "m",
  messages: [],
  tools: [],
  temperature: 0,
  maxTokens: 1000,
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
};

/** What a project's usage may hold wrongly, as a JavaScript project hands it in. */
const BAD_TOKENS: readonly (readonly [string, unknown])[] = [
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["a negative count", -1],
  ["a fraction", 1.5],
  ["a numeric text", "1"],
  ["null", null],
  ["beyond the safe integers", 2 ** 60],
];
const BAD_COSTS: readonly (readonly [string, unknown])[] = [
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["negative", -0.5],
  ["a text", "0.1"],
  ["null", null],
];

class Breaker {
  readonly told: string[] = [];
  recordSuccess(): Promise<undefined> {
    this.told.push("success");
    return Promise.resolve(undefined);
  }
  recordFailure(): Promise<undefined> {
    this.told.push("failure");
    return Promise.resolve(undefined);
  }
}

async function* chunks(parts: readonly string[]) {
  await Promise.resolve();
  for (const part of parts) yield part;
}

/** Streams the carrier reads: `result` settles to `settled` whatever it is. */
async function consumedWith(settled: unknown): Promise<{
  readonly error: unknown;
  readonly told: readonly string[];
  readonly released: readonly number[];
}> {
  const breaker = new Breaker();
  const released: number[] = [];
  const stream: ModelProviderStream = {
    textStream: chunks([SECRET]),
    result: Promise.resolve(settled) as ModelProviderStream["result"],
  };
  const carrier = transportStreamCarrier(() => stream, REQUEST, undefined, {
    provider: "p",
    clock: new VirtualClock(),
    timeout: seconds(5),
    maxStreamDuration: minutes(5),
    breaker,
  });
  const attempt = await carrier.send(new AbortController().signal, {
    gate: undefined,
    timeout: seconds(5),
    maxStreamDuration: minutes(5),
    startedAt: 0,
    clock: new VirtualClock(),
  });
  if (attempt.kind !== "answered") throw new Error("not answered", { cause: attempt });
  const held = attempt.answer.withRelease((tokens) => {
    released.push(tokens);
    return Promise.resolve();
  });
  const error = await held
    .consume(() => Promise.resolve())
    .then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  return { error, told: breaker.told, released };
}

const STREAM_MESSAGE =
  "p: stream(request).result must settle to { usage: { inputTokens, outputTokens }, cost?, finishReason? }";

describe("#1298 AC1: a stream's settled usage is checked before the breaker is told", () => {
  it.each(
    BAD_TOKENS.flatMap(
      ([name, bad]) =>
        [
          [`inputTokens ${name}`, { usage: { ...USAGE, inputTokens: bad } }],
          [`outputTokens ${name}`, { usage: { ...USAGE, outputTokens: bad } }],
        ] as const,
    ),
  )(
    "%s: the project's bug, the breaker told nothing, the room released",
    async (_name, settled) => {
      const { error, told, released } = await consumedWith(settled);

      expect(error).toBeInstanceOf(ConfigError.ModelProvider);
      expect((error as Error).message).toBe(STREAM_MESSAGE);
      expect((error as Error).message).not.toContain(SECRET);
      expect(told).toEqual([]);
      expect(released).toEqual([0]);
    },
  );

  it.each(BAD_COSTS)(
    "a cost that is %s: the project's bug, the breaker told nothing, the room released",
    async (_name, cost) => {
      const { error, told, released } = await consumedWith({ usage: USAGE, cost });

      expect(error).toBeInstanceOf(ConfigError.ModelCost);
      expect(error).toMatchObject({
        code: "config.model-cost",
        field: "cost",
        message:
          "p: stream(request).result reported a cost that is no amount (a finite, non-negative number)",
      });
      expect(told).toEqual([]);
      expect(released).toEqual([0]);
    },
  );

  it.each([
    ["null", null],
    ["no usage", {}],
    ["a cost and no tokens", { cost: 0.1 }],
    ["a usage that is null", { usage: null }],
  ])(
    "a result of %s is refused naming stream(request), with the room released",
    async (_name, settled) => {
      const { error, told, released } = await consumedWith(settled);

      expect((error as Error).message).toBe(STREAM_MESSAGE);
      expect(told).toEqual([]);
      expect(released).toEqual([0]);
    },
  );

  it("zero tokens, a free call (cost 0) and an absent cost are good results: the breaker is told a success once", async () => {
    for (const settled of [
      { usage: { ...USAGE, inputTokens: 0, outputTokens: 0 } },
      { usage: USAGE, cost: usd(0) },
      { usage: USAGE, cost: undefined },
    ]) {
      const { error, told, released } = await consumedWith(settled);

      expect(error).toBeUndefined();
      expect(told).toEqual(["success"]);
      expect(released).toHaveLength(1);
    }
  });
});

const response = (changes: Record<string, unknown>): unknown => ({
  text: SECRET,
  usage: USAGE,
  ...changes,
});
const COMPLETE_MESSAGE = (message: string): boolean =>
  message ===
  "p: complete(request) must answer { text, toolCalls?, usage: { inputTokens, outputTokens }, cost?, finishReason? }";

describe("#1298 AC2: complete()'s response is checked the same way", () => {
  it.each(
    BAD_TOKENS.flatMap(
      ([name, bad]) =>
        [
          [`inputTokens ${name}`, response({ usage: { ...USAGE, inputTokens: bad } })],
          [`outputTokens ${name}`, response({ usage: { ...USAGE, outputTokens: bad } })],
        ] as const,
    ),
  )("%s is the project's bug", (_name, answered) => {
    expect(() => aiMessageOf(answered, "m", "p")).toThrow(ConfigError.ModelProvider);
    try {
      aiMessageOf(answered, "m", "p");
    } catch (error) {
      expect(COMPLETE_MESSAGE((error as Error).message)).toBe(true);
      expect((error as Error).message).not.toContain(SECRET);
    }
  });

  it.each(BAD_COSTS)(
    "a cost that is %s is ConfigError.ModelCost, as a stream's is",
    (_name, cost) => {
      expect(() => aiMessageOf(response({ cost }), "m", "p")).toThrow(ConfigError.ModelCost);
      expect(() => aiMessageOf(response({ cost }), "m", "p")).toThrow(
        "p: complete(request) reported a cost that is no amount (a finite, non-negative number)",
      );
    },
  );

  it.each([
    ["null", null],
    ["a text", SECRET],
    ["no usage", { text: "a" }],
  ])("a response of %s is refused", (_name, answered) => {
    expect(() => aiMessageOf(answered, "m", "p")).toThrow(ConfigError.ModelProvider);
  });

  it("whole tokens, zero tokens, cost 0 and no cost are good", () => {
    expect(aiMessageOf(response({}), "m", "p").usage_metadata?.input_tokens).toBe(1);
    expect(
      aiMessageOf(
        response({ usage: { ...USAGE, inputTokens: 0, outputTokens: 0 }, cost: 0 }),
        "m",
        "p",
      ).usage_metadata?.total_tokens,
    ).toBe(0);
  });

  it("cached-token counts that are left out count as 0, and one that is no count is the project's bug", () => {
    const left = { inputTokens: 1, outputTokens: 2 };

    expect(
      aiMessageOf(response({ usage: left }), "m", "p").usage_metadata?.input_token_details,
    ).toEqual({ cache_read: 0, cache_creation: 0 });
    for (const [, bad] of BAD_TOKENS.filter(([name]) => name !== "null")) {
      expect(() =>
        aiMessageOf(response({ usage: { ...USAGE, cacheReadTokens: bad } }), "m", "p"),
      ).toThrow(ConfigError.ModelProvider);
      expect(() =>
        aiMessageOf(response({ usage: { ...USAGE, cacheWriteTokens: bad } }), "m", "p"),
      ).toThrow(ConfigError.ModelProvider);
    }
  });
});
