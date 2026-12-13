/**
 * #1550 AC1: the expected cost and latency of a start by percentile — the 10 / 20 / 100 sample thresholds
 * (below one a percentile is unknown, never extrapolated), the tree summary (child spend counted once, the
 * union of overlapping pauses taken off the wall time), the partition by snapshot and profile, a failed run
 * counted apart, a record from before #1550 read through its spend and times, and the summary surviving a
 * payload compaction. The shard `expected-bounds` mutates `describe/expected-bounds.ts`,
 * `app/tree-summary.ts` and `eval/percentile.ts`.
 */
import { describe, expect, it } from "vitest";
import { legacyTreeSummaryOf, pauseWaitOf, treeSummaryOf } from "../../src/app/tree-summary.js";
import {
  computeStartExpectations,
  percentileText,
  sampleOfRecord,
  type ExpectationSample,
  type StartExpectationStats,
} from "../../src/describe/expected-bounds.js";
import { expectationSnapshotOf } from "../../src/describe/expected-snapshot.js";
import { expectationOfStart, expectedReportLines } from "../../src/describe/expected-report.js";
import { MIN_SAMPLES, percentilesOf } from "../../src/eval/percentile.js";
import { CostReport } from "../../src/finops/usage.js";
import { compactedRecordOf } from "../../src/infrastructure/execution-history-compaction.js";
import {
  ExecutionHistoryStatus,
  type ExecutionTreeSummary,
} from "../../src/infrastructure/execution-history-types.js";
import { executionHistoryRecordOfJson } from "../../src/infrastructure/stored-history.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const at = (iso: string): Date => new Date(iso);

const summaryOf = (
  ms: number,
  extra: Partial<ExecutionTreeSummary> = {},
): ExecutionTreeSummary => ({
  totalUsd: ms / 1000,
  outputTokens: ms,
  totalTokens: ms * 2,
  activeDurationMs: ms,
  wallDurationMs: ms,
  pauseWaitMs: 0,
  snapshotHash: "snap-a",
  profile: "prod",
  ...extra,
});

const sampleOf = (
  ms: number,
  extra: Omit<Partial<ExpectationSample>, "summary"> & {
    summary?: Partial<ExecutionTreeSummary>;
  } = {},
): ExpectationSample => ({
  workflow: "desk-workflow",
  start: "desk-start",
  status: ExecutionHistoryStatus.Finished,
  endedAtMs: NOW - 1000 + ms,
  tenantId: "acme",
  ...extra,
  summary: summaryOf(ms, extra.summary),
});

const runs = (count: number): ExpectationSample[] =>
  Array.from({ length: count }, (_, index) => sampleOf(index + 1));

const stats = (samples: readonly ExpectationSample[], query = {}) =>
  computeStartExpectations(samples, query, {
    source: "execution-history",
    nowMs: NOW,
    snapshotHash: "snap-a",
  });

describe("#1550 AC1: percentilesOf and the sample thresholds", () => {
  it("MIN_SAMPLES is 10 / 20 / 100", () => {
    expect(MIN_SAMPLES).toEqual({ p50: 10, p95: 20, p99: 100 });
  });

  it.each([
    [9, null, null, null],
    [10, 5, null, null],
    [15, 8, null, null],
    [19, 10, null, null],
    [20, 10, 19, null],
    [40, 20, 38, null],
    [99, 50, 95, null],
    [100, 50, 95, 99],
    [120, 60, 114, 119],
  ])(
    "n=%i: p50 %s, p95 %s, p99 %s (nearest rank, null below the threshold)",
    (n, p50, p95, p99) => {
      const values = Array.from({ length: n }, (_, index) => index + 1).reverse();

      expect(percentilesOf(values)).toEqual({ p50, p95, p99, sampleCount: n });
    },
  );

  it("never extrapolates: no samples give three nulls", () => {
    expect(percentilesOf([])).toEqual({ p50: null, p95: null, p99: null, sampleCount: 0 });
  });
});

describe("#1550 AC1: the tree summary", () => {
  const second = (n: number): Date => at(`2026-01-05T09:00:${String(n).padStart(2, "0")}.000Z`);

  it("unions overlapping pauses of parallel children: [10s..40s] and [20s..50s] wait 40 s, not 60", () => {
    const wait = pauseWaitOf(
      [
        { askedAt: second(10), resolvedAt: second(40) },
        { askedAt: second(20), resolvedAt: second(50) },
      ],
      { startMs: second(0).getTime(), endMs: second(59).getTime() },
    );

    expect(wait).toBe(40_000);
  });

  it("counts disjoint pauses apart, clamps to the window and ends an open one at the end", () => {
    const window = { startMs: second(10).getTime(), endMs: second(50).getTime() };

    expect(
      pauseWaitOf(
        [
          { askedAt: second(0), resolvedAt: second(15) },
          { askedAt: second(20), resolvedAt: second(25) },
          { askedAt: second(45), resolvedAt: undefined },
          { askedAt: second(55), resolvedAt: second(58) },
        ],
        window,
      ),
    ).toBe(5_000 + 5_000 + 5_000);
  });

  it("an engulfed pause adds nothing; a pause of no length adds nothing", () => {
    const window = { startMs: second(0).getTime(), endMs: second(59).getTime() };

    expect(
      pauseWaitOf(
        [
          { askedAt: second(10), resolvedAt: second(50) },
          { askedAt: second(20), resolvedAt: second(30) },
          { askedAt: second(30), resolvedAt: second(30) },
        ],
        window,
      ),
    ).toBe(40_000);
  });

  it("active time is the wall time without the waits; the spend is the root's, children counted once", () => {
    const spend = { totalUsd: 0.25 as never, outputTokens: 40, totalTokens: 100 };
    const summary = treeSummaryOf({
      spend,
      startedAt: second(0).toISOString(),
      endedAt: second(59).toISOString(),
      pauses: [
        { askedAt: second(10), resolvedAt: second(40) },
        { askedAt: second(20), resolvedAt: second(50) },
      ],
      identity: { buildId: "b1", snapshotHash: "s1", profile: "prod+economy" },
    });

    expect(summary).toEqual({
      totalUsd: 0.25,
      outputTokens: 40,
      totalTokens: 100,
      wallDurationMs: 59_000,
      pauseWaitMs: 40_000,
      activeDurationMs: 19_000,
      buildId: "b1",
      snapshotHash: "s1",
      profile: "prod+economy",
    });
  });

  it("leaves out an identity it was not given, and reads no summary from a time it cannot read", () => {
    const spend = { totalUsd: 0 as never, outputTokens: 0, totalTokens: 0 };
    const summary = treeSummaryOf({
      spend,
      startedAt: second(0).toISOString(),
      endedAt: second(1).toISOString(),
      pauses: [],
    });

    expect(summary).not.toHaveProperty("buildId");
    expect(summary).not.toHaveProperty("snapshotHash");
    expect(summary).not.toHaveProperty("profile");
    expect(treeSummaryOf({ spend, startedAt: "", endedAt: "x", pauses: [] })).toBeUndefined();
  });

  it("a clock that ran back gives a zero wall time, never a negative one", () => {
    const summary = treeSummaryOf({
      spend: { totalUsd: 0 as never, outputTokens: 0, totalTokens: 0 },
      startedAt: second(30).toISOString(),
      endedAt: second(10).toISOString(),
      pauses: [{ askedAt: second(0), resolvedAt: second(59) }],
    });

    expect(summary?.wallDurationMs).toBe(0);
    expect(summary?.pauseWaitMs).toBe(0);
    expect(summary?.activeDurationMs).toBe(0);
  });
});

describe("#1550 AC1: the expectations of a start", () => {
  it("N=9: every percentile unknown; N=15: p50 only; N=40: p50 and p95; N=120: all three", () => {
    expect(stats(runs(9))[0]?.activeDurationMs).toEqual({ p50: null, p95: null, p99: null });
    expect(stats(runs(15))[0]?.activeDurationMs).toEqual({ p50: 8, p95: null, p99: null });
    expect(stats(runs(40))[0]?.activeDurationMs).toEqual({ p50: 20, p95: 38, p99: null });
    const [full] = stats(runs(120));
    expect(full?.activeDurationMs).toEqual({ p50: 60, p95: 114, p99: 119 });
    expect(full?.outputTokens).toEqual({ p50: 60, p95: 114, p99: 119 });
    expect(full?.spendUsd.p99).toBeCloseTo(0.119);
    expect(full?.sampleCount).toBe(120);
  });

  it("reads the active and the wall time apart: a human wait is in the wall time only", () => {
    const waited = Array.from({ length: 10 }, (_, index) =>
      sampleOf(index + 1, {
        summary: { wallDurationMs: index + 3_600_001, pauseWaitMs: 3_600_000 },
      }),
    );
    const [found] = stats(waited);

    expect(found?.activeDurationMs.p50).toBe(5);
    expect(found?.wallDurationMs.p50).toBe(3_600_005);
  });

  it("a failed or cancelled run is counted apart and never deflates a percentile", () => {
    const failed = Array.from({ length: 30 }, () =>
      sampleOf(5, { status: ExecutionHistoryStatus.Failed }),
    );
    const cancelled = [sampleOf(5, { status: ExecutionHistoryStatus.Cancelled })];
    const [found] = stats([...runs(20), ...failed, ...cancelled]);

    expect(found?.sampleCount).toBe(20);
    expect(found?.nonFinishedCount).toBe(31);
    expect(found?.activeDurationMs.p50).toBe(10);
  });

  it("partitions by snapshot and profile; build all joins builds and says so", () => {
    const mixed = [
      ...runs(10),
      ...runs(10).map((one) => ({ ...one, summary: { ...one.summary, snapshotHash: "snap-b" } })),
      ...runs(10).map((one) => ({ ...one, summary: { ...one.summary, profile: "dev" } })),
    ];

    const current = stats(mixed);
    expect(current.map((one) => [one.profile, one.snapshotHash, one.sampleCount])).toEqual([
      ["dev", "snap-a", 10],
      ["prod", "snap-a", 10],
    ]);
    expect(current.every((one) => !one.mixedBuilds)).toBe(true);

    const all = stats(mixed, { build: "all" });
    const prod = all.find((one) => one.profile === "prod");
    expect(prod?.sampleCount).toBe(20);
    expect(prod?.mixedBuilds).toBe(true);
    expect(prod).not.toHaveProperty("snapshotHash");
    expect(stats(mixed, { profile: "dev" }).map((one) => one.profile)).toEqual(["dev"]);
  });

  it("a build id selects that build's runs", () => {
    const some = [
      ...runs(10).map((one) => ({
        ...one,
        summary: { ...one.summary, buildId: "b-old", snapshotHash: "s-old" },
      })),
      ...runs(10).map((one) => ({ ...one, summary: { ...one.summary, buildId: "b-new" } })),
    ];

    const [found] = stats(some, { build: "b-old" });
    expect(found?.sampleCount).toBe(10);
    expect(found?.buildId).toBe("b-old");
    expect(found?.snapshotHash).toBe("s-old");
  });

  it("windows the runs, keeps the latest maxSamples and filters by tenant", () => {
    const old = sampleOf(1, { endedAtMs: NOW - 8 * 24 * 3600_000 });
    const recent = runs(12);
    const other = sampleOf(1, { tenantId: "beta" });

    expect(stats([old, ...recent])[0]?.sampleCount).toBe(12);
    expect(stats([old, ...recent], { windowMs: 9 * 24 * 3600_000 })[0]?.sampleCount).toBe(13);
    // the latest 10 of 12: runs 3..12
    expect(stats(recent, { maxSamples: 10 })[0]?.activeDurationMs.p50).toBe(7);
    expect(stats([...recent, other], { tenantId: "beta" })[0]?.sampleCount).toBe(1);
    expect(stats([...recent, other], { tenantId: "gamma" })).toEqual([]);
  });

  it("a run that ended after now is not read, and the order is by workflow, start, profile", () => {
    const future = sampleOf(1, { endedAtMs: NOW + 1 });
    const second = { ...sampleOf(1), start: "a-start" };
    const third = { ...sampleOf(1), workflow: "a-workflow" };

    expect(stats([future])).toEqual([]);
    expect(stats([sampleOf(1), second, third]).map((one) => [one.workflow, one.start])).toEqual([
      ["a-workflow", "desk-start"],
      ["desk-workflow", "a-start"],
      ["desk-workflow", "desk-start"],
    ]);
  });

  it("the snapshot carries no tenant, no execution id and no value", () => {
    const snapshot = expectationSnapshotOf({
      application: "desk-application",
      generatedAt: at("2026-01-10T00:00:00.000Z"),
      source: "execution-history",
      snapshotHash: "snap-a",
      stats: stats(runs(12)),
    });
    const text = JSON.stringify(snapshot);

    expect(text).not.toContain("acme");
    expect(text).not.toContain("tenantId");
    expect(text).not.toContain("executionId");
    expect(snapshot.minSamples).toEqual({ p50: 10, p95: 20, p99: 100 });
    expect(snapshot.kind).toBe("agboss.expectation-stats");
    expect(snapshot.schema).toBe(1);
    expect(snapshot).toMatchObject({
      application: "desk-application",
      generatedAt: "2026-01-10T00:00:00.000Z",
      source: "execution-history",
      snapshotHash: "snap-a",
    });
    const bare = expectationSnapshotOf({
      application: "a",
      generatedAt: at("2026-01-10T00:00:00.000Z"),
      source: "eval",
      stats: [],
    });
    expect(bare).not.toHaveProperty("snapshotHash");
    expect(bare.source).toBe("eval");
  });

  it("an unknown percentile reads as 'unknown (n=…, need ≥…)'", () => {
    const format = (value: number): string => `${String(value)} ms`;

    expect(percentileText(null, { n: 9, need: 10, format })).toBe("unknown (n=9, need ≥10)");
    expect(percentileText(5, { n: 9, need: 10, format })).toBe("5 ms");
  });
});

describe("#1550 AC1: the record, from before #1550 and after a compaction", () => {
  const withSummary = recordOf("run-1", { treeSummary: summaryOf(5_000) });

  it("a record without a summary reads through its spend and its times", () => {
    const sample = sampleOfRecord(recordOf("old-1"));

    expect(sample?.summary.wallDurationMs).toBe(5_000);
    expect(sample?.summary.activeDurationMs).toBe(5_000);
    expect(sample?.summary.totalUsd).toBe(0);
    expect(sample?.workflow).toBe("desk-workflow");
    expect(sample?.start).toBe("desk-workflow-start");
    expect(legacyTreeSummaryOf({ ...recordOf("old-2"), endedAt: undefined })).toBeUndefined();
  });

  it("reads no sample from a record that runs or rests", () => {
    expect(
      sampleOfRecord(recordOf("run-2", { status: ExecutionHistoryStatus.Paused })),
    ).toBeUndefined();
    expect(
      sampleOfRecord({
        ...recordOf("run-3", { status: ExecutionHistoryStatus.Running }),
        endedAt: "2026-01-05T09:00:05.000Z",
      }),
    ).toBeUndefined();
    expect(sampleOfRecord({ ...recordOf("run-4"), endedAt: "not a time" })).toBeUndefined();
  });

  it("the summary survives compactedRecordOf and the stored JSON, and the compacted record still reads as a sample", () => {
    const compacted = compactedRecordOf({
      ...withSummary,
      spend: CostReport.fromUsage([]),
    });
    const stored = executionHistoryRecordOfJson(JSON.parse(JSON.stringify(compacted)));

    expect(compacted.payloadCompacted).toBe(true);
    expect(compacted.treeSummary).toEqual(summaryOf(5_000));
    expect(stored.treeSummary).toEqual(summaryOf(5_000));
    expect(sampleOfRecord(stored)?.summary.activeDurationMs).toBe(5_000);
  });

  it("a stored record without a summary still reads; one with a malformed one is unreadable", () => {
    const json = JSON.parse(JSON.stringify(recordOf("old-3"))) as Record<string, unknown>;

    expect(executionHistoryRecordOfJson(json).treeSummary).toBeUndefined();
    expect(() =>
      executionHistoryRecordOfJson({ ...json, treeSummary: { totalUsd: "x" } }),
    ).toThrow();
  });
});

describe("#1550 AC2: the expected rows beside the worst case", () => {
  const first = (found: readonly StartExpectationStats[]): StartExpectationStats => {
    const [one] = found;
    if (one === undefined) throw new Error("no stats");
    return one;
  };
  const full = first(stats(runs(120)));
  const small = first(stats(runs(12)));

  it("p50 plain, p95 and p99 with their share of the worst case, aligned under one title", () => {
    const lines = expectedReportLines(full, { seconds: 1, outputTokens: 600 }, true);

    expect(lines).toEqual([
      "Expected (execution-history, n=120, current build, profile prod)",
      "  active time    p50 60 ms · p95 114 ms (11% of worst case) · p99 119 ms (12% of worst case)",
      "  output tokens  p50 60 · p95 114 (19% of worst case) · p99 119 (20% of worst case)",
      "  spend USD      p50 $0.0600 · p95 $0.1140 · p99 $0.1190",
    ]);
  });

  it("an unknown percentile says how many samples it needs; a share under 1% is never a false zero", () => {
    const lines = expectedReportLines(small, { seconds: 1_000_000 }, false);

    expect(lines[0]).toBe("Expected (execution-history, n=12, another build, profile prod)");
    expect(lines[1]).toContain(
      "p50 6 ms · p95 unknown (n=12, need ≥20) · p99 unknown (n=12, need ≥100)",
    );
    expect(expectedReportLines(full, { seconds: 1_000_000 }, true)[1]).toContain(
      "(<1% of worst case)",
    );
  });

  it("failed runs are counted under the rows; all builds say so", () => {
    const failed = Array.from({ length: 3 }, () =>
      sampleOf(5, { status: ExecutionHistoryStatus.Failed }),
    );
    const mixed = first(stats([...runs(12), ...failed], { build: "all" }));

    expect(expectedReportLines({ ...mixed, mixedBuilds: true }, {}).at(-1)).toBe(
      "  3 did not finish (failed, stopped or cancelled): not in the percentiles",
    );
    expect(expectedReportLines({ ...mixed, mixedBuilds: true }, {})[0]).toContain("all builds");
  });

  it("picks the stats of the current snapshot, else the one with most samples, said not to be current", () => {
    const other = { ...full, snapshotHash: "snap-z", sampleCount: 5 };
    const start = { workflow: "desk-workflow", start: "desk-start" };

    expect(expectationOfStart([other, full], start, "snap-a")).toEqual({
      stats: full,
      isCurrent: true,
    });
    expect(expectationOfStart([other, full], start, "snap-q")).toEqual({
      stats: full,
      isCurrent: false,
    });
    expect(expectationOfStart([full], { ...start, start: "none" }, "snap-a")).toBeUndefined();
    expect(expectationOfStart([{ ...full, source: "eval" }], start, "snap-q")?.isCurrent).toBe(
      true,
    );
  });
});
