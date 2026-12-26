import { describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { assertHourPrice, noHourPrice, oneHourWritesOf } from "../../src/finops/one-hour-writes.js";
import { costOf, type TokenUsage } from "../../src/finops/usage.js";
import { ModelCost, type ModelPrice } from "../../src/models/cost.js";
import { priceOf } from "../../src/models/cost.js";
import { usd, type Usd } from "../../src/units/index.js";

const usage = (cacheWriteTokens: number): TokenUsage => ({
  inputTokens: 1000,
  outputTokens: 10,
  cacheReadTokens: 0,
  cacheWriteTokens,
});
const carrier = (details?: number, metadata?: unknown) => ({
  usage_metadata: {
    input_tokens: 1000,
    output_tokens: 10,
    ...(details === undefined
      ? {}
      : { input_token_details: { ephemeral_1h_input_tokens: details } }),
  },
  ...(metadata === undefined
    ? {}
    : { response_metadata: { cache_write_1h_input_tokens: metadata } }),
});

const PRICE: ModelPrice = {
  inputPerMillion: usd(3),
  outputPerMillion: usd(15),
  cacheWritePerMillion: usd(3.75),
  cacheWrite1hPerMillion: usd(6),
};

describe("#1517: the cache writes of a call kept for an hour", () => {
  it("are what the token details say, else what the metadata says — a stream merges its details by name", () => {
    expect(oneHourWritesOf(carrier(40), usage(100))).toBe(40);
    expect(oneHourWritesOf(carrier(undefined, 30), usage(100))).toBe(30);
    expect(oneHourWritesOf(carrier(40, 30), usage(100))).toBe(40);
    expect(oneHourWritesOf(carrier(0, 30), usage(100))).toBe(0);
    expect(oneHourWritesOf(carrier(), usage(100))).toBe(0);
    expect(oneHourWritesOf({}, usage(100))).toBe(0);
  });

  it("never more than the call wrote, never negative, never a number that is none", () => {
    expect(oneHourWritesOf(carrier(500), usage(100))).toBe(100);
    expect(oneHourWritesOf(carrier(-5), usage(100))).toBe(0);
    expect(oneHourWritesOf(carrier(Number.NaN), usage(100))).toBe(0);
    expect(oneHourWritesOf(carrier(Number.POSITIVE_INFINITY), usage(100))).toBe(0);
    expect(oneHourWritesOf(carrier(undefined, "30"), usage(100))).toBe(0);
    expect(oneHourWritesOf(carrier(undefined, Number.NaN), usage(100))).toBe(0);
  });

  it("are priced by their own price: the rest of the writes by the write price", () => {
    // 1000 input, of which 100 written: 40 for an hour, 60 for five minutes
    const micro = 900 * 3 + 60 * 3.75 + 40 * 6 + 10 * 15;

    expect(costOf(usage(100), PRICE, 40)).toBeCloseTo(micro / 1_000_000, 12);
    expect(costOf(usage(100), PRICE)).toBeCloseTo((900 * 3 + 100 * 3.75 + 10 * 15) / 1_000_000, 12);
  });

  it("with no price of their own are refused, naming the field, whatever else the price holds", () => {
    const { cacheWrite1hPerMillion: _hour, ...bare } = PRICE;
    const refuse = (): ConfigError.ModelCost => {
      try {
        assertHourPrice(bare, 1);
      } catch (error) {
        return error as ConfigError.ModelCost;
      }
      throw new Error("not refused");
    };

    expect(refuse()).toBeInstanceOf(ConfigError.ModelCost);
    expect(refuse().field).toBe("cacheWrite1hPerMillion");
    expect(refuse().message).toContain("no cacheWrite1hPerMillion");
    expect(() => {
      assertHourPrice(bare, 0);
    }).not.toThrow();
    expect(() => {
      assertHourPrice(PRICE, 5);
    }).not.toThrow();
    expect(() => costOf(usage(100), bare, 40)).toThrow(ConfigError.ModelCost);
  });

  it("noHourPrice omits model when none is given and carries it when given", () => {
    const anonymous = noHourPrice();
    const named = noHourPrice("claude-sonnet");

    expect(anonymous).not.toHaveProperty("model");
    expect(named.model).toBe("claude-sonnet");
  });

  it("the price table keeps the price of an hour's write, and adds none it was not given", () => {
    const table = ModelCost.fromPrices({
      a: PRICE,
      b: { inputPerMillion: usd(1), outputPerMillion: usd(2) },
    });

    expect(priceOf(table, "a")?.cacheWrite1hPerMillion).toBe(6);
    expect(priceOf(table, "b")).not.toHaveProperty("cacheWrite1hPerMillion");
    expect(() =>
      ModelCost.fromPrices({ c: { ...PRICE, cacheWrite1hPerMillion: -1 as Usd } }),
    ).toThrow("cacheWrite1hPerMillion");
  });
});
