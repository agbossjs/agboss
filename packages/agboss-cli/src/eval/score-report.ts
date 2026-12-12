import type { TraceScore, TraceScoresSummary } from "@agboss/core/internal";
import { CheckStatus } from "@agboss/core/eval";
import type { CommandContext } from "../cli/context.js";
import { writeOutputFile } from "./output-file.js";
import {
  spinLinesOf,
  spinPartOf,
  type ExecutionSpinFinding,
  type SpinPart,
} from "./spin-findings.js";
import type { SpinTally } from "./spin-scoring.js";

/**
 * What `agboss eval score-traces` says and writes once it scored (#865): the summary, one line per execution that
 * failed a check and one per tool spin (#1525) — structure only —, every score as a JSON line to `--out`, and the
 * result `--json` prints.
 */

/** What a scoring came to: the summary, every score, and the tool spins read on the way. */
export interface Scored {
  readonly summary: TraceScoresSummary;
  readonly scores: readonly TraceScore[];
  readonly spins: SpinTally;
}

/** The lines a person reads: the summary, then one per execution that failed a check — structure only. */
function linesOf(
  summary: TraceScoresSummary,
  failed: readonly TraceScore[],
  limit: number,
): string[] {
  const lines = [
    `scored ${String(summary.scored)} (execution, suite) pairs: ${String(summary.passed)} passed, ${String(summary.failed)} failed, ${String(summary.unchecked)} unchecked; $${summary.spentUsd.toFixed(4)} spent`,
  ];
  const notes: readonly (readonly [number, string])[] = [
    [summary.skipped.payloadCompacted, "executions skipped: their payloads were compacted"],
    [summary.skipped.noSuite, "executions skipped: their workflow has no suite"],
    [summary.marked, "executions marked as anomalies"],
  ];
  for (const [count, what] of notes) if (count > 0) lines.push(`${String(count)} ${what}`);
  if (summary.budgetExceeded !== undefined)
    lines.push(`the ${summary.budgetExceeded} limit was reached: the model judges stopped`);
  for (const score of failed.slice(0, limit))
    lines.push(
      `  failed ${score.suite} on ${score.workflow} (${score.executionId}, tenant ${score.tenantId}): ${score.checks
        .filter((check) => check.status === CheckStatus.Failed)
        .map((check) => check.check)
        .join(", ")}`,
    );
  if (failed.length > limit)
    lines.push(`  … ${String(failed.length - limit)} more: --out <file> keeps every score`);
  return lines;
}

/** Writes every score as a JSON line to `--out`; the files created. */
export function writtenOf(
  context: CommandContext,
  out: string | undefined,
  scores: readonly TraceScore[],
): string[] {
  if (out === undefined) return [];
  writeOutputFile(context, out, scores.map((score) => `${JSON.stringify(score)}\n`).join(""));
  return [out];
}

/** What `--json` prints: the summary, the failed executions up to `--limit`, the warnings and the tool spins. */
export interface ScoreTracesResult extends SpinPart<ExecutionSpinFinding> {
  readonly kind: "agboss.score-traces";
  readonly summary: TraceScoresSummary;
  readonly failed: readonly TraceScore[];
  readonly warnings: readonly string[];
  /** How many executions spun. */
  readonly spinExecutions: number;
  /** How many of them `--mark-anomalies` marked `agent.tool-spin`. */
  readonly spinMarked: number;
}

/** What a scoring came to, as the command says it and hands it back: the lines, then the result. */
export function reportedOf(
  context: CommandContext,
  scored: Scored,
  warnings: readonly string[],
  limit: number,
): ScoreTracesResult {
  const { summary, scores, spins } = scored;
  const failed = scores.filter((score) => score.passed === false);
  const spinLines = spinLinesOf(spins.findings, limit);
  if (spins.marked > 0)
    spinLines.push(`${String(spins.marked)} executions marked as anomalies: agent.tool-spin`);
  for (const line of [...warnings, ...linesOf(summary, failed, limit), ...spinLines])
    context.say(line);
  return {
    kind: "agboss.score-traces",
    summary,
    failed: failed.slice(0, limit),
    warnings,
    ...spinPartOf(spins.findings),
    spinExecutions: spins.executions,
    spinMarked: spins.marked,
  };
}
