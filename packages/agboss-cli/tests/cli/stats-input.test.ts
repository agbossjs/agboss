/**
 * #1550: what `--stats <path>` reads, each file by its marker — an `executions stats` file, an `executions export`
 * JSONL, an eval baseline — and what it refuses (`stats.unreadable`, exit 2). The shard `cli-expectations` mutates
 * `cli/stats-input.ts`.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import { ExecutionHistoryStatus } from "@agboss/core";
import { computeStartExpectations, expectationSnapshotOf } from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { readStatsFile, statsPathOf } from "../../src/cli/stats-input.js";
import { baselineTextOf } from "../../src/eval/baseline-compact.js";
import { baselineOf, caseOf, metricsOf, sectionOf } from "../eval/baseline-fixtures.js";

const dir = mkdtempSync(join(tmpdir(), "agboss-stats-input-"));
const context = asFixture<CommandContext>({
  command: "check",
  values: {},
  positionals: [],
  json: false,
  io: { stdout: process.stdout, stderr: process.stderr, env: {}, cwd: dir },
  say: () => undefined,
  warn: () => undefined,
});
const write = (name: string, text: string): string => (writeFileSync(join(dir, name), text), name);
const refusal = (path: string): CliError => {
  try {
    readStatsFile(context, path);
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("read");
};

const recordLine = (n: number, over: object = {}): string =>
  JSON.stringify({
    kind: "agboss.execution-record",
    schema: 1,
    status: ExecutionHistoryStatus.Finished,
    startedAt: "2026-01-05T09:00:00.000Z",
    endedAt: "2026-01-05T09:00:10.000Z",
    tenantId: "acme-secret",
    workflow: { name: "w" },
    start: { name: `s${String(n % 2)}` },
    spend: { totalUsd: 0.1, outputTokens: 10, totalTokens: 20 },
    pauses: [],
    treeSummary: {
      totalUsd: 0.1,
      outputTokens: 10,
      totalTokens: 20,
      activeDurationMs: n * 1000,
      wallDurationMs: n * 1000,
      pauseWaitMs: 0,
      snapshotHash: "snap",
    },
    ...over,
  });

describe("#1550: a stats file", () => {
  it("is read as the stats it holds", () => {
    const stats = computeStartExpectations(
      [
        {
          workflow: "w",
          start: "s",
          status: ExecutionHistoryStatus.Finished,
          endedAtMs: 1,
          summary: {
            totalUsd: 0,
            outputTokens: 1,
            totalTokens: 1,
            activeDurationMs: 1,
            wallDurationMs: 1,
            pauseWaitMs: 0,
          },
        },
      ],
      { build: "all", windowMs: 1e12 },
      { source: "execution-history", nowMs: 5 },
    );
    const file = write(
      "stats.json",
      JSON.stringify(
        expectationSnapshotOf({
          application: "a",
          generatedAt: new Date(0),
          source: "execution-history",
          stats,
        }),
      ),
    );

    expect(readStatsFile(context, file)).toEqual(stats);
  });

  it("#1626 T2: of one instance is refused, and read with --accept-instance-stats, which says whose figures they are", () => {
    const window = { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" };
    const file = write(
      "instance.json",
      JSON.stringify({
        ...{ kind: "agboss.expectation-stats", stats: [], scope: "instance" },
        instance: { instanceId: "i-7", window },
      }),
    );
    const whose =
      "instance.json has the figures of one instance (i-7, 2026-01-01T00:00:00.000Z to 2026-01-02T00:00:00.000Z), not of the whole application";

    expect(refusal(file)).toMatchObject({
      kind: "usage",
      code: "stats.one-instance",
      message: whose,
      advice: {
        hint: "write one with agboss executions stats where the application's records are kept, or pass --accept-instance-stats to read these as they are",
      },
    });
    const warn = vi.fn();
    const values = { "accept-instance-stats": true };
    expect(readStatsFile({ ...context, values, warn }, file)).toEqual([]);
    expect(warn.mock.calls).toEqual([[whose]]);

    const bare = write(
      "instance-bare.json",
      JSON.stringify({ kind: "agboss.expectation-stats", stats: [], scope: "instance" }),
    );
    expect(refusal(bare)).toMatchObject({
      kind: "usage",
      code: "stats.one-instance",
      message:
        "instance-bare.json has the figures of one instance (undefined, undefined to undefined), not of the whole application",
    });
  });

  it("#1626: --accept-instance-stats without --stats is refused, not ignored", () => {
    const values = { "accept-instance-stats": true };
    let thrown: unknown;
    try {
      statsPathOf({ ...context, values });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message: expect.stringContaining("needs --stats <path>"),
    });
    expect(statsPathOf({ ...context, values: { ...values, stats: "f" } })).toBe("f");
    expect(statsPathOf(context)).toBeUndefined();
  });

  it("without a list of stats is unreadable, naming the file and why", () => {
    const error = refusal(
      write("nolist.json", JSON.stringify({ kind: "agboss.expectation-stats" })),
    );

    expect(error).toMatchObject({ kind: "usage", code: "stats.unreadable" });
    expect(error.message).toBe("nolist.json is not a stats file this agboss reads: no stats list");
    expect(error.advice.hint).toBe(
      "write one with agboss executions stats --output <file>, or pass an executions export or an eval baseline / run artifact",
    );
  });
});

describe("#1550: an executions export", () => {
  it("is read as the runs it holds, per start and snapshot, whatever their age; a line that is no record is skipped", () => {
    const lines = [
      ...Array.from({ length: 10 }, (_, n) => recordLine(n + 1)),
      "not json",
      recordLine(1, { status: ExecutionHistoryStatus.Paused, endedAt: undefined }),
    ];
    const found = readStatsFile(context, write("export.jsonl", `${lines.join("\n")}\n\n`));

    expect(
      found.map((one) => [one.workflow, one.start, one.source, one.sampleCount, one.snapshotHash]),
    ).toEqual([
      ["w", "s0", "execution-history", 5, "snap"],
      ["w", "s1", "execution-history", 5, "snap"],
    ]);
    expect(JSON.stringify(found)).not.toContain("acme-secret");
  });

  it("a line that is JSON but no record of an export, null or a record of another kind, is skipped, never read as one", () => {
    const lines = [
      ...Array.from({ length: 10 }, (_, n) => recordLine(n + 1)),
      "null",
      recordLine(3, { kind: "agboss.execution-note" }),
    ];

    const found = readStatsFile(context, write("foreign.jsonl", lines.join("\n")));

    expect(found.map((one) => [one.start, one.sampleCount])).toEqual([
      ["s0", 5],
      ["s1", 5],
    ]);
  });

  it("an export with no usable record is empty stats, not an error", () => {
    expect(
      readStatsFile(context, write("none.jsonl", `${recordLine(1, { endedAt: "x" })}\n`)),
    ).toEqual([]);
  });
});

describe("#1550: an eval baseline", () => {
  const cases = Array.from({ length: 20 }, (_, n) =>
    caseOf(`case-${String(n)}`, {
      metrics: metricsOf({ latencyMs: (n + 1) * 100, usd: (n + 1) / 100 }),
    }),
  );

  it("is read as one sample per case that ran: its latency is the time, its spend the spend, its output tokens unknown", () => {
    const file = write(
      "baseline.json",
      baselineTextOf(baselineOf({ full: sectionOf(cases), core: sectionOf(cases) })),
    );

    const [one] = readStatsFile({ ...context, values: { tier: EvalTier.Full } }, file);

    expect(one).toMatchObject({ source: "eval", sampleCount: 20, mixedBuilds: false });
    expect(one?.activeDurationMs).toEqual({ p50: 1000, p95: 1900, p99: null });
    expect(one?.wallDurationMs).toEqual(one?.activeDurationMs);
    expect(one?.spendUsd.p95).toBeCloseTo(0.19);
    expect(one?.outputTokens).toEqual({ p50: null, p95: null, p99: null });
  });

  it("a case with no measured latency is left out, never a zero", () => {
    const some = [
      caseOf("a", { metrics: metricsOf({ latencyMs: undefined }) }),
      ...cases.slice(0, 12),
    ];
    const file = write(
      "partial.json",
      baselineTextOf(baselineOf({ full: sectionOf(some), core: sectionOf(some) })),
    );

    expect(readStatsFile(context, file)[0]?.sampleCount).toBe(12);
  });
});

describe("#1550: what is no stats file", () => {
  it("a missing file, text that is neither JSON nor JSON Lines, and JSON with no marker are unreadable", () => {
    expect(refusal("missing.json").message).toContain("it cannot be read");
    expect(refusal(write("text.txt", "hello")).message).toContain("not JSON or JSON Lines");
    expect(refusal(write("plain.json", "{}")).message).toContain(
      "no marker of a stats, export or eval file",
    );
    expect(refusal(write("array.json", "[]")).code).toBe("stats.unreadable");
    expect(refusal(write("empty.json", "")).code).toBe("stats.unreadable");
  });
});

describe("#1550: the edges of the files", () => {
  const cases = Array.from({ length: 12 }, (_, n) =>
    caseOf(`case-${String(n)}`, { metrics: metricsOf({ latencyMs: (n + 1) * 100 }) }),
  );
  const baselineWith = (extra: ReturnType<typeof caseOf>[]) => {
    const some = [...cases, ...extra];
    return baselineTextOf(baselineOf({ full: sectionOf(some), core: sectionOf(some) }));
  };

  it("a case that did not run, or has no figures, is no sample", () => {
    const extra = [
      caseOf("never", { executed: 0, planned: 2, skipped: 2, passed: 0 }),
      caseOf("bare", { metrics: undefined }),
    ];

    expect(readStatsFile(context, write("edges.json", baselineWith(extra)))[0]?.sampleCount).toBe(
      12,
    );
  });

  it("an export is read whole however long its runs span, with blank lines before and between", () => {
    const old = (n: number) =>
      recordLine(n, {
        startedAt: "2025-01-05T09:00:00.000Z",
        endedAt: `2025-01-${String(10 + n).padStart(2, "0")}T09:00:00.000Z`,
      });
    const text = `\n\n${Array.from({ length: 10 }, (_, n) => old(n + 1)).join("\n\n")}\n`;

    const counts = readStatsFile(context, write("spread.jsonl", text)).map(
      (one) => one.sampleCount,
    );

    expect(counts).toEqual([5, 5]);
  });

  it("a text whose first line is JSON but no record, and a lone line that is no JSON, are unreadable", () => {
    expect(refusal(write("note.jsonl", `{"note":1}\n${recordLine(1)}\n`)).message).toContain(
      "not JSON or JSON Lines",
    );
    expect(refusal(write("note.json", '{"note":1}')).message).toContain("no marker");
    expect(refusal(write("lone.txt", "{ nope")).message).toContain("not JSON or JSON Lines");
  });
});
