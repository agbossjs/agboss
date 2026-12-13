/**
 * #1550: what `--stats <path>` reads, each file by its marker — an `executions stats` file, an `executions export`
 * JSONL, an eval baseline — and what it refuses (`stats.unreadable`, exit 2). The shard `cli-expectations` mutates
 * `cli/stats-input.ts`.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import { ExecutionHistoryStatus } from "@agboss/core";
import { computeStartExpectations, expectationSnapshotOf } from "@agboss/core/internal";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { readStatsFile } from "../../src/cli/stats-input.js";
import { baselineTextOf } from "../../src/eval/baseline-compact.js";
import { baselineOf, caseOf, metricsOf, sectionOf } from "../eval/baseline-fixtures.js";

const dir = mkdtempSync(join(tmpdir(), "agboss-stats-input-"));
const context = {
  command: "check",
  values: {},
  positionals: [],
  json: false,
  io: { stdout: process.stdout, stderr: process.stderr, env: {}, cwd: dir },
  say: () => undefined,
  warn: () => undefined,
} as unknown as CommandContext;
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

  it("without a list of stats is unreadable, naming the file and why", () => {
    const error = refusal(
      write("nolist.json", JSON.stringify({ kind: "agboss.expectation-stats" })),
    );

    expect(error).toMatchObject({ kind: "usage", code: "stats.unreadable" });
    expect(error.message).toBe("nolist.json is not a stats file this agboss reads: no stats list");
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

    const [one] = readStatsFile(
      { ...context, values: { tier: EvalTier.Full } } as CommandContext,
      file,
    );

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
