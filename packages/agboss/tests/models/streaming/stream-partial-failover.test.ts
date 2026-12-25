import { AIMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { answeredUsageOf } from "../../../src/finops/charged-call.js";
import type { UsageRecord } from "../../../src/finops/usage.js";
import { CostSource } from "../../../src/finops/cost-source.js";
import { earlierUsageRecordsOf, partialUsageRecordsOf } from "../../../src/finops/partial-usage.js";
import { ModelCost } from "../../../src/models/index.js";
import { failedChainOf, streamedSharesOf } from "../../../src/models/fallback-shares.js";
import { failedCallWith } from "../../../src/models/transport/failed-call.js";
import { markedFallbackMessage } from "../../../src/models/fallback.js";
import {
  withFailoverTrace,
  withPartialSpend,
  type FallbackServer,
} from "../../../src/models/transport/stream-partial.js";
import { usd } from "../../../src/units/index.js";

/**
 * #1399: the partial spend of a call a fallback chain served is recorded under the provider, model
 * and price that served the chunks, each share apart, and never twice (a report and a count).
 */

const usage = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 };
const primary = {
  model: "primary/m",
  modelProvider: "primary-provider",
  price: { inputPerMillion: usd(1), outputPerMillion: usd(2) },
};
const backup: FallbackServer = {
  provider: "backup-provider",
  model: "backup/m",
  cost: ModelCost.fromPrices({
    "backup/m": { inputPerMillion: usd(10), outputPerMillion: usd(20) },
  }),
};
const unpricedBackup: FallbackServer = {
  provider: "free-provider",
  model: "free/m",
  cost: undefined,
};
const call = { requestChars: 40, answerChars: 20 };

describe("#1399: a fallback-served call's partial spend", () => {
  it("is recorded under the provider and model that served the chunks, at its price", () => {
    const error = withFailoverTrace(withPartialSpend(new Error("x"), { usage }), {
      server: backup,
      earlier: [],
    });

    const records = partialUsageRecordsOf("agent", primary, error, call);

    expect(records).toEqual([
      expect.objectContaining({
        provider: "backup-provider",
        model: "backup/m",
        inputTokens: 100,
        outputTokens: 50,
        costSource: CostSource.PriceTable,
        costUsd: (100 * 10 + 50 * 20) / 1_000_000,
      }),
    ]);
  });

  it("a fallback's cache writes kept for an hour cost their own price (review 0.1.4 L1)", () => {
    const usage = {
      inputTokens: 100,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 100,
    };
    const spent = withPartialSpend(new Error("x"), { usage, cacheWrite1hTokens: 60 });
    const price = {
      inputPerMillion: usd(10),
      outputPerMillion: usd(20),
      cacheWritePerMillion: usd(12),
      cacheWrite1hPerMillion: usd(30),
    };
    const at = (own: object) => {
      const cost = ModelCost.fromPrices({ "backup/m": { ...price, ...own } });
      const server = { ...backup, cost };
      const [record] = partialUsageRecordsOf(
        "agent",
        primary,
        withFailoverTrace(spent, { server, earlier: [] }),
        call,
      );
      return record;
    };

    expect(at({})?.costUsd).toBeCloseTo((40 * 12 + 60 * 30) / 1_000_000, 12);
    // a price that names none for them is not guessed: the tokens are kept, unpriced, as a primary's are
    expect(at({ cacheWrite1hPerMillion: undefined })).toMatchObject({
      provider: "backup-provider",
      inputTokens: 100,
      costUsd: 0,
      costSource: CostSource.Unpriced,
    });
  });

  it("a fallback's answer with one-hour writes its price does not name is refused, naming the field, its tokens kept", () => {
    const answer = (hour: number) =>
      markedFallbackMessage(
        new AIMessage({
          content: "ok",
          usage_metadata: {
            input_tokens: 100,
            output_tokens: 5,
            total_tokens: 105,
            input_token_details: { cache_creation: 100 },
          },
          response_metadata: { cache_write_1h_input_tokens: hour },
        }),
        backup,
      );
    const kept: UsageRecord[] = [];
    const spec = {
      caller: "agent",
      settings: primary,
      sink: (records: readonly UsageRecord[]) => kept.push(...records),
    };
    const refused = (): unknown => {
      try {
        return answeredUsageOf(spec, answer(60));
      } catch (error) {
        return error;
      }
    };

    expect(refused()).toBeInstanceOf(ConfigError.ModelCost);
    expect(refused()).toMatchObject({ field: "cacheWrite1hPerMillion", model: "backup/m" });
    expect(kept[0]).toMatchObject({
      provider: "backup-provider",
      inputTokens: 100,
      costSource: CostSource.Unpriced,
    });
    expect(answeredUsageOf(spec, answer(0)).costSource).toBe(CostSource.PriceTable);
  });

  it("a primary's streamed failure is a share for each attempt billed, and for the text that came", () => {
    const spend = (inputTokens: number) => ({ usage: { ...usage, inputTokens } });
    const failed = failedCallWith(new Error("x"), { spend: spend(2), retried: [spend(1)] });
    const none = { text: false, chars: 0 };

    expect(streamedSharesOf(failed, none)).toEqual([
      { reported: spend(1), chars: 0 },
      { reported: spend(2), chars: 0 },
    ]);
    expect(streamedSharesOf(new Error("x"), none)).toEqual([]);
    expect(streamedSharesOf(new Error("x"), { text: true, chars: 8 })).toEqual([{ chars: 8 }]);
  });

  it("a fallback with no price is tokens at 0 USD under its own provider, never the primary's price", () => {
    const error = withFailoverTrace(new Error("x"), { server: unpricedBackup, earlier: [] });

    const records = partialUsageRecordsOf("agent", primary, error, call);

    expect(records).toEqual([
      expect.objectContaining({
        provider: "free-provider",
        model: "free/m",
        costUsd: 0,
        costSource: CostSource.Estimated,
      }),
    ]);
  });

  it("the primary's chunks before the failover are its own share, the fallback's the rest", () => {
    const error = withFailoverTrace(new Error("x"), {
      server: backup,
      earlier: [{ chars: 8 }],
    });

    const records = partialUsageRecordsOf("agent", primary, error, call);

    expect(records).toHaveLength(2);
    expect(records[0]).toEqual(
      expect.objectContaining({
        model: "primary/m",
        provider: "primary-provider",
        outputTokens: 2,
      }),
    );
    expect(records[1]).toEqual(
      expect.objectContaining({ model: "backup/m", provider: "backup-provider", outputTokens: 3 }),
    ); // (20 - 8) chars: 3 tokens
  });

  it("a provider's report replaces its count: the two are never both recorded", () => {
    const error = withFailoverTrace(withPartialSpend(new Error("x"), { usage }), {
      server: backup,
      earlier: [{ chars: 8, reported: { usage: { ...usage, inputTokens: 7, outputTokens: 5 } } }],
    });

    const records = partialUsageRecordsOf("agent", primary, error, call);

    expect(
      records.map((record) => [record.model, record.inputTokens, record.outputTokens]),
    ).toEqual([
      ["primary/m", 7, 5],
      ["backup/m", 100, 50],
    ]);
  });

  it("no trace: the call's own provider and price, as before", () => {
    const records = partialUsageRecordsOf("agent", primary, new Error("x"), call);

    expect(records).toEqual([
      expect.objectContaining({
        model: "primary/m",
        provider: "primary-provider",
        outputTokens: 5,
      }),
    ]);
  });

  it("retried attempts on a failed call with no failover trace are recorded under the call's own provider", () => {
    const spend = { usage: { ...usage, inputTokens: 12, outputTokens: 3 } };
    const failed = failedCallWith(new Error("x"), { retried: [spend] });

    const records = partialUsageRecordsOf("agent", primary, failed, {
      requestChars: 40,
      answerChars: 0,
    });

    expect(records).toEqual([
      expect.objectContaining({
        model: "primary/m",
        provider: "primary-provider",
        inputTokens: 12,
        outputTokens: 3,
      }),
    ]);
  });

  it("failedChainOf wraps only when earlier shares or error shares exist", () => {
    const plain = new Error("x");
    const billed = withPartialSpend(new Error("y"), { usage });
    const share = { reported: { usage }, chars: 0 };

    expect(failedChainOf(plain, backup, [])).toBe(plain);
    expect(failedChainOf(plain, backup, [share])).not.toBe(plain);
    expect(failedChainOf(billed, backup, [])).not.toBe(billed);
  });
});

describe("#1399: the earlier shares of a call a fallback answered", () => {
  it("are recorded under the failed provider, beside the answer's own record", () => {
    const answered = markedFallbackMessage(new AIMessage({ content: "ok" }), backup, [
      { chars: 8 },
    ]);

    const records = earlierUsageRecordsOf("agent", primary, answered.response_metadata, 40);

    expect(records).toEqual([
      expect.objectContaining({
        model: "primary/m",
        provider: "primary-provider",
        outputTokens: 2,
      }),
    ]);
  });

  it("a call served with no failed share before it has none", () => {
    const answered = markedFallbackMessage(new AIMessage({ content: "ok" }), backup);

    expect(earlierUsageRecordsOf("agent", primary, answered.response_metadata, 40)).toEqual([]);
  });
});
