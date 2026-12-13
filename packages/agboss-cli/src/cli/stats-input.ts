import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  EXPECTATION_STATS_KIND,
  computeStartExpectations,
  sampleOfRecord,
  type ExpectationSample,
} from "@agboss/core/internal";
import type { EvalRunReport } from "@agboss/core/eval";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
  type StartExpectationStats,
} from "@agboss/core";
import type { CommandContext } from "./context.js";
import { CliError } from "./errors.js";
import { EVAL_BASELINE_KIND } from "../eval/baseline-compact.js";
import { readBaselineOrRun } from "../eval/baseline-read.js";
import { tierOf } from "../eval/run-options.js";

/**
 * What `--stats <path>` reads (#1550): an `agboss executions stats` file, an `agboss executions export` JSONL,
 * or an eval `.baseline.json` / `.run.json` — each by its marker, never by its name. The samples of the
 * execution history and of an eval are never one distribution: a file is one source. Nothing is read of
 * the process and nothing from a store.
 */

const unreadable = (path: string, why: string): CliError =>
  new CliError(
    "usage",
    "stats.unreadable",
    `${path} is not a stats file this agboss reads: ${why}`,
    {
      hint: "write one with agboss executions stats --output <file>, or pass an executions export or an eval baseline / run artifact",
    },
  );

/** One eval case's means as a sample: its latency is both active and wall time; its tokens are the total, so output tokens stay unknown. */
function evalStatsOf(report: EvalRunReport): readonly StartExpectationStats[] {
  const ran = report.cases.filter((one) => one.metrics !== undefined && one.executed > 0);
  const nowMs = report.endedAt.getTime();
  const samples: ExpectationSample[] = ran.flatMap((one) => {
    const metrics = one.metrics;
    if (metrics === undefined) return [];
    // a case with no measured latency says nothing of the time: left out, never a zero
    const latency = metrics.latencyMs;
    if (latency === undefined) return [];
    return [
      {
        workflow: report.workflow.name,
        start: report.start,
        status: ExecutionHistoryStatus.Finished,
        endedAtMs: nowMs,
        summary: {
          totalUsd: metrics.usd,
          outputTokens: 0,
          totalTokens: metrics.tokens,
          activeDurationMs: latency,
          wallDurationMs: latency,
          pauseWaitMs: 0,
          ...(report.profile === undefined ? {} : { profile: report.profile }),
        },
      },
    ];
  });
  return computeStartExpectations(
    samples,
    { build: "all", windowMs: 365 * 24 * 3600_000 },
    { source: "eval", nowMs },
  ).map((one) => ({
    ...one,
    // an eval keeps total tokens only: the output tokens are not known, never zero
    outputTokens: { p50: null, p95: null, p99: null },
  }));
}

/** The stats a file holds, read by its marker. */
export function readStatsFile(
  context: CommandContext,
  path: string,
): readonly StartExpectationStats[] {
  let text: string;
  try {
    text = readFileSync(resolve(context.io.cwd, path), "utf8");
  } catch {
    throw unreadable(path, "it cannot be read");
  }
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const first = ((): unknown => {
    try {
      return JSON.parse(lines[0] ?? "");
    } catch {
      return undefined;
    }
  })();
  const kindOf = (value: unknown): unknown => (value as { kind?: unknown } | undefined)?.kind;
  if (kindOf(first) === "agboss.execution-record") {
    const samples = lines.flatMap((line) => {
      try {
        const sample = sampleOfRecord(JSON.parse(line) as ExecutionHistoryRecord);
        return sample === undefined ? [] : [sample];
      } catch {
        return [];
      }
    });
    return computeStartExpectations(
      samples,
      { windowMs: Number.MAX_SAFE_INTEGER / 2 },
      { source: "execution-history", nowMs: Math.max(0, ...samples.map((one) => one.endedAtMs)) },
    );
  }
  let whole: unknown;
  try {
    whole = JSON.parse(text);
  } catch {
    throw unreadable(path, "not JSON or JSON Lines");
  }
  if (kindOf(whole) === EXPECTATION_STATS_KIND) {
    const { stats } = whole as { stats?: unknown };
    if (!Array.isArray(stats)) throw unreadable(path, "no stats list");
    return stats as readonly StartExpectationStats[];
  }
  if (kindOf(whole) === EVAL_BASELINE_KIND || kindOf(whole) === "agboss.eval-run")
    return evalStatsOf(readBaselineOrRun(context, path, tierOf(context)).report);
  throw unreadable(path, "no marker of a stats, export or eval file");
}
