/**
 * #1518: the tokens of a Gemini body for the provider's token rate limit: `totalTokenCount`, else the
 * parts of the usage; the OpenAI dialect's reading is as it was.
 */
import { describe, expect, it } from "vitest";
import {
  geminiTokensIn,
  tokensIn,
  releasedAtBodyEnd,
} from "../../../src/models/calls/response-usage.js";
import { tokenUsageOf, usageMetadataOf } from "../../../src/models/gemini/gemini-pricing.js";

describe("#1518: tokensIn reads Gemini's usageMetadata", () => {
  it("the last totalTokenCount of a stream is the call's: every event reports a running one", () => {
    const body = [
      'data: {"usageMetadata":{"promptTokenCount":10,"totalTokenCount":10}}',
      'data: {"usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 5, "totalTokenCount": 15}}',
    ].join("\n\n");

    expect(tokensIn(body)).toBe(15);
    expect(geminiTokensIn(body)).toBe(15);
  });

  it("without a total, the prompt, the candidates and the thinking are summed", () => {
    const body =
      '{"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5,"thoughtsTokenCount":7}}';

    expect(tokensIn(body)).toBe(22);
    expect(geminiTokensIn('{"usageMetadata":{"promptTokenCount":10}}')).toBe(10);
    expect(geminiTokensIn('{"usageMetadata":{"candidatesTokenCount":5}}')).toBe(5);
    expect(geminiTokensIn('{"usageMetadata":{"thoughtsTokenCount":7}}')).toBe(7);
    expect(geminiTokensIn("{}")).toBe(0);
  });

  it("an OpenAI body adds nothing of Gemini's, and a body with no usage is 0", () => {
    expect(tokensIn('{"usage":{"prompt_tokens":3,"completion_tokens":4}}')).toBe(7);
    expect(tokensIn('{"usage":{"total_tokens":9,"prompt_tokens":3,"completion_tokens":4}}')).toBe(
      9,
    );
    expect(tokensIn("no usage")).toBe(0);
  });

  it("a response read to its end releases the room with the tokens Gemini reported", async () => {
    const released: number[] = [];
    const response = releasedAtBodyEnd(
      new Response('data: {"usageMetadata":{"totalTokenCount":42}}\n\n'),
      (tokens) => {
        released.push(tokens);
        return Promise.resolve();
      },
    );

    await response.text();

    expect(released).toEqual([42]);
  });
});

describe("#1518: what a Gemini answer used, in the ledger's terms", () => {
  it("input is the prompt (cached included), output the candidates plus the thinking, cache read the cached", () => {
    const usage = {
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 30,
      cachedContentTokenCount: 40,
      totalTokenCount: 150,
    };

    expect(tokenUsageOf(usage)).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
    });
    expect(usageMetadataOf(usage)).toEqual({
      input_tokens: 100,
      output_tokens: 50,
      total_tokens: 150,
      input_token_details: { cache_read: 40, cache_creation: 0 },
      output_token_details: { reasoning: 30 },
    });
  });

  it("fields a report leaves out are 0, and cached tokens equal to the prompt are fine", () => {
    expect(tokenUsageOf({})).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(tokenUsageOf({ promptTokenCount: 5, cachedContentTokenCount: 5 }).cacheReadTokens).toBe(
      5,
    );
    expect(() => tokenUsageOf({ promptTokenCount: 5, cachedContentTokenCount: 6 })).toThrow(
      "more cached tokens than prompt tokens",
    );
  });
});
