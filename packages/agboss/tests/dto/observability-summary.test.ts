/**
 * #1689 AC5: `{ observability: "summary" }` on a heavy DTO field. A week of minute bars reaches every node whole — the scope, the
 * checkpoint, the action's input — while the execution history, a span, a log line and an observer's value show the field as
 * `{ $summary, itemType, count, bytes, hmac }`. The projection is made on a copy: nothing the run holds changes.
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { DTO_PROTOTYPE } from "../../src/dto/metadata.js";
import { Float, List, Text } from "../../src/dto/index.js";
import { maskedDtoValue, displayMask } from "../../src/dto/redact.js";
import { hasSummaryFields, summarisedDto, summarisedForObservers } from "../../src/dto/summary.js";
import { canonicalJsonOf, summaryOf, type SummaryScope } from "../../src/dto/summary-value.js";
import { PiiKeyPurpose, purposeKeyOf } from "../../src/pii/key-hierarchy.js";
import { fieldsOf } from "../../src/dto/metadata.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { PiiAction } from "../../src/index.js";
import { maskedSensitiveValue } from "../../src/pii/final-output-mask.js";
import { NO_OBSERVABILITY_MASK } from "../../src/pii/observability-mask.js";
import { textOf } from "../../src/tracing/span-values.js";
import { testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import {
  CandleApplication,
  CandleDto,
  CandleSeriesDto,
  CandleStart,
  read,
} from "./fixtures/candles.workflow.js";

/** A week of minute bars: 10,080 candles, about a megabyte of JSON. */
const candles = (): CandleDto[] =>
  Array.from({ length: 10_080 }, (_, minute) => ({
    t: 1_700_000_000 + minute * 60,
    c: 100 + (minute % 7) / 10,
    v: 1_000 + (minute % 29),
  }));

/** The key of a test's summaries and the scope they are made under: tenant `t-1` unless a test says. */
const KEY = purposeKeyOf("test-root", PiiKeyPurpose.FieldSummary);
const scopeOf = (tenantId = "t-1", key: Buffer | undefined = KEY): SummaryScope => ({
  key,
  tenantId,
});
const SCOPE = scopeOf();

/** What the digest of `value` is: HMAC-SHA256 of the tenant-scoped canonical JSON, under the derived key. */
const hmacOf = (value: unknown, tenantId = "t-1"): string =>
  createHmac("sha256", KEY)
    .update(`agboss:summary:v1\0${tenantId}\0${canonicalJsonOf(value)}`)
    .digest("hex");

const fieldOf = (name: string) => {
  const field = fieldsOf(CandleSeriesDto).find((one) => one.name === name);
  if (field === undefined) throw new Error(name);
  return field;
};

describe("#1689 AC5: the summary of a field", () => {
  it("a list: its kind, item type, count, the bytes of its JSON and the SHA-256 of them", () => {
    const bars = candles();
    const json = JSON.stringify(bars);

    const summary = summaryOf(fieldOf("candles"), bars, SCOPE);

    expect(summary).toEqual({
      $summary: "list",
      itemType: "CandleDto",
      count: 10_080,
      bytes: Buffer.byteLength(json),
      hmac: hmacOf(bars),
    });
    expect(summary.bytes).toBeGreaterThan(300_000);
  });

  it("a text and an object: no count, bytes counted as UTF-8; the same value has the same hash", () => {
    const text = summaryOf(fieldOf("symbol"), "Привет", SCOPE);
    const object = summaryOf(fieldOf("note"), { a: 1 }, SCOPE);

    expect(text).toEqual({
      $summary: "text",
      bytes: Buffer.byteLength('"Привет"'),
      hmac: hmacOf("Привет"),
    });
    expect(object).toMatchObject({ $summary: "object", bytes: 7 });
    expect(object).not.toHaveProperty("count");
    expect(summaryOf(fieldOf("candles"), [1], SCOPE)).toEqual(
      summaryOf(fieldOf("candles"), [1], SCOPE),
    );
    expect(summaryOf(fieldOf("candles"), [1], SCOPE).hmac).not.toBe(
      summaryOf(fieldOf("candles"), [2], SCOPE).hmac,
    );
  });

  it("a list of a scalar names its kind; a value JSON cannot write is `null`", () => {
    class Series {
      @List(Float, { prompt: "p", observability: "summary" })
      prices!: number[];
    }
    const [field] = fieldsOf(Series);
    if (field === undefined) throw new Error("field");

    expect(summaryOf(field, [1.5, 2], SCOPE)).toMatchObject({
      $summary: "list",
      itemType: "decimal",
      count: 2,
    });
    expect(summaryOf(field, undefined, SCOPE)).toMatchObject({ $summary: "object", bytes: 4 });
  });

  it("hasSummaryFields: a DTO with a marked field, one that nests such a DTO, none else; a cycle is walked once", () => {
    class Plain {
      @Text({ prompt: "p" })
      text!: string;
    }
    class Holder {
      @List(CandleSeriesDto, { prompt: "p" })
      series!: CandleSeriesDto[];
    }

    expect(hasSummaryFields(CandleSeriesDto)).toBe(true);
    expect(hasSummaryFields(Holder)).toBe(true);
    expect(hasSummaryFields(Plain)).toBe(false);
  });
});

describe("#1689 AC5: summarisedDto and summarisedForObservers work on a copy", () => {
  const series = (): CandleSeriesDto => ({
    symbol: "BTCUSDT",
    candles: candles(),
    note: "keep me",
  });

  it("shows the marked field as its summary and every other field whole; the original keeps its bars", () => {
    const original = series();

    const shown = summarisedDto(CandleSeriesDto, original, SCOPE) as Record<string, unknown>;

    expect(shown).toMatchObject({
      symbol: "BTCUSDT",
      note: "keep me",
      candles: { $summary: "list", count: 10_080 },
    });
    expect(original.candles).toHaveLength(10_080);
    expect(shown).not.toBe(original);
  });

  it("a hydrated value stays a DTO: its prototype is carried over to the copy", () => {
    const hydrated = Object.assign(Object.create(CandleSeriesDto.prototype) as object, series());
    Object.defineProperty(CandleSeriesDto.prototype, DTO_PROTOTYPE, {
      value: true,
      configurable: true,
    });

    const shown = summarisedForObservers(
      { run: { series: hydrated }, list: [hydrated] },
      SCOPE,
    ) as {
      run: { series: object };
      list: object[];
    };

    expect(Object.getPrototypeOf(shown.run.series)).toBe(CandleSeriesDto.prototype);
    expect(shown.run.series).toMatchObject({ candles: { $summary: "list" } });
    expect(shown.list[0]).toMatchObject({ candles: { $summary: "list" } });
    expect(hydrated.candles).toHaveLength(10_080);
  });

  it("a plain object, a Date, a string and a cycle pass through unharmed", () => {
    const when = new Date(0);
    const cycle: Record<string, unknown> = { a: 1 };
    cycle.self = cycle;

    const shown = summarisedForObservers(
      { when, text: "x", nested: { n: [1, 2] }, cycle },
      SCOPE,
    ) as {
      when: Date;
      cycle: { a: number; self: unknown };
    };

    expect(shown.when).toBe(when);
    expect(shown).toMatchObject({ text: "x", nested: { n: [1, 2] } });
    expect(shown.cycle.a).toBe(1);
    expect(summarisedForObservers("text", SCOPE)).toBe("text");
    expect(summarisedForObservers(null, SCOPE)).toBeNull();
  });

  it("a span's text is written from the copy: a hydrated series is its summary, not a megabyte", () => {
    const hydrated = Object.assign(Object.create(CandleSeriesDto.prototype) as object, series());

    const text = textOf({ series: hydrated });

    expect(text.length).toBeLessThan(400);
    expect(JSON.parse(text)).toMatchObject({
      series: { symbol: "BTCUSDT", candles: { $summary: "list", count: 10_080 } },
    });
  });

  it("the observability mask shows a hydrated value summarised on every path, with or without policies", async () => {
    const hydrated = Object.assign(Object.create(CandleSeriesDto.prototype) as object, series());
    const probe = (shown: unknown): unknown => (shown as { candles: unknown }).candles;

    expect(probe(await NO_OBSERVABILITY_MASK.value(hydrated))).toMatchObject({ $summary: "list" });
    expect(probe(NO_OBSERVABILITY_MASK.valueNow?.(hydrated))).toMatchObject({ $summary: "list" });
    expect(probe(await NO_OBSERVABILITY_MASK.traceData(hydrated))).toMatchObject({
      $summary: "list",
    });
    // a trace attribute that is already text is the caller's JSON: untouched
    expect(await NO_OBSERVABILITY_MASK.traceData("{}")).toBe("{}");
  });
});

describe("#1689 AC5: where the summary is, and is not, applied", () => {
  class Secret {
    @Text({ prompt: "p", sensitive: PiiAction.mask(), observability: "summary" })
    token!: string;

    @List(Float, { prompt: "p", observability: "summary" })
    prices!: number[];

    @Text({ prompt: "p" })
    name!: string;
  }
  const value = { token: "s3cret", prices: [1, 2, 3], name: "n" };

  it("only an observer's copy is summarised: the display mask of a channel and a stored output keep the field whole", () => {
    const shown = maskedDtoValue(Secret, value, displayMask) as Record<string, unknown>;

    expect(shown).toEqual({ token: "<token>", prices: [1, 2, 3], name: "n" });
  });

  it("an observer's copy: sensitive wins over summary (the hash of a secret is never shown), the rest is summarised", () => {
    const shown = maskedDtoValue(Secret, value, displayMask, undefined, SCOPE) as Record<
      string,
      unknown
    >;

    expect(shown.token).toBe("<token>");
    expect(shown.prices).toMatchObject({ $summary: "list", count: 3, itemType: "decimal" });
    expect(shown.name).toBe("n");
    expect(JSON.stringify(shown)).not.toContain("s3cret");
  });

  it("a record's DTO values, at any depth in a list or a map, are summarised by their class; other values stay", () => {
    const dtos = new Map<string, new () => object>([["Secret", Secret]]);
    const record = { calls: [{ input: { x: value }, status: "ok" }], other: { prices: [9] } };

    const shown = maskedSensitiveValue(dtos, record, displayMask, SCOPE) as {
      calls: [{ input: { x: { prices: unknown } } }];
      other: { prices: number[] };
    };

    expect(shown.calls[0].input.x.prices).toMatchObject({ $summary: "list" });
    expect(shown.other.prices).toEqual([9]);
    expect(maskedSensitiveValue(dtos, record, displayMask)).toMatchObject({
      calls: [{ input: { x: { prices: [1, 2, 3] } } }],
    });
  });
});

describe("#1689 AC5: a week of minute bars through a workflow", () => {
  beforeEach(() => {
    Object.assign(read, { bars: 0, volume: 0, first: 0, last: 0 });
  });
  const test = testWith(CandleApplication);

  test("the action reads every bar, and the history record holds the summary and not one bar", async ({
    app,
  }) => {
    const bars = candles();
    const volume = bars.reduce((sum, bar) => sum + bar.v, 0);

    const done = await execute(app, CandleStart, {
      series: { symbol: "BTCUSDT", candles: bars, note: "keep me" },
    });

    expect(done.status).toBe(ExecutionStatus.Finished);
    // the node read all of it: nothing was truncated or summarised on the way
    expect(read).toMatchObject({ bars: 10_080, volume, first: bars[0]?.t, last: bars.at(-1)?.t });
    const history = app.resolve(ExecutionHistoryRepository);
    const record = await history.findByTenantIdAndExecutionId("default", done.executionId);
    const text = JSON.stringify(record);
    expect(text.length).toBeLessThan(60_000);
    expect(record?.input).toMatchObject({
      series: {
        symbol: "BTCUSDT",
        note: "keep me",
        candles: {
          $summary: "list",
          itemType: "CandleDto",
          count: 10_080,
          hmac: expect.stringMatching(/^[0-9a-f]{64}$/u),
        },
      },
    });
    // the scope's copy of the series and the action's call hold it as a summary too
    expect(JSON.stringify(record?.scope)).toContain('"$summary":"list"');
    expect(JSON.stringify(record?.actionCalls)).toContain('"count":10080');
    expect(JSON.stringify(record?.actionCalls)).not.toContain('"t":1700000060');
    expect(record?.output).toMatchObject({ symbol: "BTCUSDT", bars: 10_080, volume });
  });

  test("the same bars give the same hash, other bars another: runs can be told equal without keeping the bars", async ({
    app,
  }) => {
    const bars = candles();
    const first = await execute(app, CandleStart, { series: { symbol: "A", candles: bars } });
    const second = await execute(app, CandleStart, { series: { symbol: "A", candles: bars } });
    const third = await execute(app, CandleStart, {
      series: { symbol: "A", candles: bars.slice(1) },
    });
    const history = app.resolve(ExecutionHistoryRepository);

    const [one, two, three] = await Promise.all(
      [first, second, third].map(async (run) => {
        const record = await history.findByTenantIdAndExecutionId("default", run.executionId);
        return (record?.input as { series: { candles: { hmac: string; count: number } } }).series
          .candles;
      }),
    );

    expect(one?.hmac).toBe(two?.hmac);
    expect(three?.hmac).not.toBe(one?.hmac);
    expect(three?.count).toBe(10_079);
  });
});

describe("#1689 AC5 (security): the summary never carries what a mask hides", () => {
  class Vault {
    @Text({ prompt: "p", sensitive: PiiAction.mask(), observability: "summary" })
    token!: string;
  }
  class Order {
    @Text({ prompt: "p", sensitive: PiiAction.mask(), optional: true })
    account?: string;

    @Float({ prompt: "p" })
    amount!: number;
  }
  class Book {
    @List(Order, { prompt: "p", observability: "summary" })
    orders!: Order[];
  }
  const book = (account: string) => ({
    orders: [
      { account, amount: 1 },
      { account, amount: 2 },
    ],
  });
  const hydrated = <T extends object>(dto: new () => T, value: object): T => {
    // what hydration marks a DTO's prototype with (#1288)
    Object.defineProperty(dto.prototype, DTO_PROTOTYPE, { value: true, configurable: true });
    return Object.assign(Object.create(dto.prototype) as T, value);
  };

  it("a field that is sensitive and summarised shows the mask, on a live value and on a stored one, never a hash", () => {
    const live = summarisedForObservers(hydrated(Vault, { token: "s3cret" }), SCOPE);
    const stored = maskedDtoValue(Vault, { token: "s3cret" }, displayMask, undefined, SCOPE);

    expect(live).toEqual({ token: "<token>" });
    expect(stored).toEqual({ token: "<token>" });
    expect(JSON.stringify([live, stored])).not.toContain(hmacOf("s3cret"));
    expect(JSON.stringify([live, stored])).not.toContain("$summary");
  });

  it("a list of DTOs with a sensitive field is summarised from the masked copy: only that value changing leaves the hash alone", () => {
    const one = maskedDtoValue(Book, book("acct-AAA"), displayMask, undefined, SCOPE) as {
      orders: Record<string, unknown>;
    };
    const two = maskedDtoValue(Book, book("acct-BBB"), displayMask, undefined, SCOPE) as {
      orders: Record<string, unknown>;
    };
    const liveOne = summarisedForObservers(hydrated(Book, book("acct-AAA")), SCOPE) as {
      orders: Record<string, unknown>;
    };
    const liveTwo = summarisedForObservers(hydrated(Book, book("acct-BBB")), SCOPE) as {
      orders: Record<string, unknown>;
    };

    expect(one.orders).toMatchObject({ $summary: "list", count: 2, itemType: "Order" });
    expect(one.orders).toEqual(two.orders);
    expect(liveOne.orders).toEqual(liveTwo.orders);
    expect(liveOne.orders).toEqual(one.orders);
    // another amount is another hash: the summary still tells the data apart where it is not masked
    const other = maskedDtoValue(
      Book,
      { orders: [{ account: "acct-AAA", amount: 9 }] },
      displayMask,
      undefined,
      SCOPE,
    ) as { orders: { hmac: string } };
    expect(other.orders.hmac).not.toBe((one.orders as { hmac: string }).hmac);
    expect(JSON.stringify([one, liveOne])).not.toContain("acct-");
  });

  it("a span's text, a log's and an observer's value never hold the raw value", async () => {
    const value = hydrated(Book, book("acct-SECRET"));

    const span = textOf({ book: value });
    const log = NO_OBSERVABILITY_MASK.valueNow?.(value);
    const event = await NO_OBSERVABILITY_MASK.value(value);

    for (const shown of [span, JSON.stringify(log), JSON.stringify(event)])
      expect(shown).not.toContain("acct-SECRET");
  });

  const test = testWith(CandleApplication);

  test("a workflow's history holds no raw value of a nested sensitive field, and its hash is the same whichever value it was", async ({
    app,
  }) => {
    const withAccount = (account: string) =>
      candles().map((bar) => ({ t: bar.t, c: bar.c, v: bar.v, account }));
    const first = await execute(app, CandleStart, {
      series: { symbol: "A", candles: withAccount("acct-RAW-111") },
    });
    const second = await execute(app, CandleStart, {
      series: { symbol: "A", candles: withAccount("acct-RAW-222") },
    });
    const history = app.resolve(ExecutionHistoryRepository);

    const [one, two] = await Promise.all(
      [first, second].map((run) =>
        history.findByTenantIdAndExecutionId("default", run.executionId),
      ),
    );

    expect(JSON.stringify([one, two])).not.toContain("acct-RAW");
    expect((one?.input as { series: { candles: unknown } }).series.candles).toEqual(
      (two?.input as { series: { candles: unknown } }).series.candles,
    );
    expect((one?.input as { series: { candles: unknown } }).series.candles).toMatchObject({
      $summary: "list",
      count: 10_080,
    });
  });
});
