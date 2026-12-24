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
import { flagOption, textOption, type CommandContext } from "./context.js";
import { CliError, usageError } from "./errors.js";
import { readBaselineOrRun } from "../eval/baseline-read.js";
import { tierOf } from "../eval/run-options.js";

/**
 * What `--stats <path>` reads (#1550): an `agboss executions stats` file, an `agboss executions export` JSONL,
 * or an eval `.baseline.json` / `.run.json` — each by its marker, never by its name. The samples of the
 * execution history and of an eval are never one distribution: a file is one source. Nothing is read of
 * the process and nothing from a store.
 */

interface InstanceWindow {
  readonly from?: unknown;
  readonly to?: unknown;
}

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
  const nowMs = report.endedAt.getTime();
  const samples: ExpectationSample[] = report.cases.flatMap((one) => {
    const { metrics } = one;
    // a case that did not run, or has no measured latency, says nothing of the time: left out, never a zero
    // Stryker disable next-line ArrayDeclaration: equivalent: a value that is no sample has no end time, and is never in a window
    if (metrics?.latencyMs === undefined || one.executed === 0) return [];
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
          activeDurationMs: metrics.latencyMs,
          wallDurationMs: metrics.latencyMs,
          pauseWaitMs: 0,
        },
      },
    ];
  });
  return computeStartExpectations(samples, {}, { source: "eval", nowMs }).map((one) => ({
    ...one,
    // an eval keeps total tokens only: the output tokens are not known, never zero
    outputTokens: { p50: null, p95: null, p99: null },
  }));
}

/** What a text that is no JSON reads as: not `undefined`, which a JSON text cannot be either, but a value of its own. */
const NOT_JSON = Symbol("not json");

/** A JSON text read, or `NOT_JSON` for text that is none. */
function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return NOT_JSON;
  }
}

const kindOf = (value: unknown): unknown => (value as { kind?: unknown } | undefined)?.kind;

/** The stats of an executions export: its records' samples, whatever their age, each line read alone. */
function exportStatsOf(lines: readonly string[]): readonly StartExpectationStats[] {
  const samples = lines.flatMap((line) => {
    const record = jsonOf(line);
    // a line that is no record of an export (a blank, a note, a partial write) is left out
    const sample =
      kindOf(record) === "agboss.execution-record"
        ? sampleOfRecord(record as ExecutionHistoryRecord)
        : undefined;
    return sample === undefined ? [] : [sample];
  });
  return computeStartExpectations(
    samples,
    { windowMs: Number.MAX_SAFE_INTEGER / 2 },
    { source: "execution-history", nowMs: Math.max(0, ...samples.map((one) => one.endedAtMs)) },
  );
}

/**
 * One instance's figures (`executions stats --remote`, #1626) are not the application's: beside a worst case they would read as what
 * ran everywhere. Refused, unless `--accept-instance-stats` says it is known; then the report says whose they are.
 */
function acceptScope(context: CommandContext, path: string, file: unknown): void {
  const { scope, instance } = file as {
    readonly scope?: unknown;
    readonly instance?: { readonly instanceId?: unknown; readonly window?: InstanceWindow };
  };
  if (scope !== "instance") return;
  const { from, to } = instance?.window ?? {};
  const whose = `${path} has the figures of one instance (${String(instance?.instanceId)}, ${String(from)} to ${String(to)}), not of the whole application`;
  if (!flagOption(context.values, "accept-instance-stats"))
    throw new CliError("usage", "stats.one-instance", whose, {
      hint: "write one with agboss executions stats where the application's records are kept, or pass --accept-instance-stats to read these as they are",
    });
  context.warn(whose);
}

/** The file of `--stats`, none when it is not given; `--accept-instance-stats` alone is refused, as it would be ignored. */
export function statsPathOf(context: CommandContext): string | undefined {
  const path = textOption(context.values, "stats");
  if (path === undefined && flagOption(context.values, "accept-instance-stats"))
    throw usageError(
      context.command,
      "usage.option-value",
      "option --accept-instance-stats needs --stats <path>",
    );
  return path;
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
  const lines = text.trimStart().split("\n");
  // Stryker disable next-line StringLiteral: equivalent: a split always has a first line
  const firstLine = lines[0] ?? "";
  if (kindOf(jsonOf(firstLine)) === "agboss.execution-record") return exportStatsOf(lines);
  const whole = jsonOf(text);
  if (whole === NOT_JSON) throw unreadable(path, "not JSON or JSON Lines");
  if (kindOf(whole) === EXPECTATION_STATS_KIND) {
    const { stats } = whole as { stats?: unknown };
    if (!Array.isArray(stats)) throw unreadable(path, "no stats list");
    acceptScope(context, path, whole);
    return stats as readonly StartExpectationStats[];
  }
  try {
    return evalStatsOf(readBaselineOrRun(context, path, tierOf(context)).report);
  } catch {
    throw unreadable(path, "no marker of a stats, export or eval file");
  }
}
