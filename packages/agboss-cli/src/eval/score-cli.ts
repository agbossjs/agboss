import { usd } from "@agboss/core/units";
import {
  checkEvalSuite,
  modelJudgesOf,
  scoreTraces,
  SpendMeter,
  type BuiltApplication,
  type TraceScore,
  type TraceScoresSummary,
} from "@agboss/core/internal";
import type { Class } from "@agboss/core";
import { CheckStatus } from "@agboss/core/eval";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { judgeGateOf, triggerOf } from "./judge-gate-cli.js";
import { limitOf, sinceOf, tenantOf, untilOf, type Reading } from "./mine-options.js";
import { openRecordsOf } from "./mine-records.js";
import { writeOutputFile } from "./output-file.js";
import { concurrencyOf, maxSpendOf, maxTokensOf } from "./run-options.js";
import { buildOf } from "./run-shared.js";
import { COMMAND, scorersOf, suitesOf, type SuiteScorer } from "./score-suites.js";

/**
 * `agboss eval score-traces [--suite <name> | --workflow <name> | --all] (--tenant <id> | --all-tenants | --records <export.jsonl>)
 * [--since <ISO|duration>] [--until <ISO>] [--sample <0..1>] [--concurrency <N>] [--max-spend <usd>] [--max-tokens <n>]
 * [--include-running] [--mark-anomalies] [--show-text] [--out <score-traces.jsonl>] [--limit <N>]` (#865): the kept executions
 * scored against the checks of `@EvalSuite`s, no model re-run. The deterministic checks — the suite's `tools` expectations
 * and its code judges — run on every execution at $0. A model judge runs only on the `--sample` of executions, only when
 * `--max-spend` or `--max-tokens` caps what it may cost, and only through the Judge Gate: a judge that is not reliable
 * stops the command with exit 8 and scores nothing (the same gate, the same cache, as `eval run`). What it prints is
 * structure; the reason a check failed is shown only with `--show-text`, in an envelope marked untrusted (#1453,
 * decision 18). With `--mark-anomalies`, against a live history, an execution that failed a check gets the anomaly
 * mark `score-traces.failed`, so a payload compaction never strips it before `mine-traces` or `--from-execution`.
 */

/** The fraction of executions a model judge reads when `--sample` says none. */
const DEFAULT_SAMPLE = 0.1;

/** `--sample <0..1>`: the fraction of executions the model judges read. */
function sampleOf(context: CommandContext): number {
  const given = textOption(context.values, "sample");
  if (given === undefined) return DEFAULT_SAMPLE;
  const sample = Number(given);
  if (given.trim() !== "" && Number.isFinite(sample) && sample >= 0 && sample <= 1) return sample;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --sample needs a number from 0 to 1, got "${given}"`,
  );
}

/** What the options say, each read before anything is loaded or built: a usage error costs nothing. */
function optionsOf(context: CommandContext) {
  const now = new Date();
  const options = {
    sample: sampleOf(context),
    maxSpendUsd: maxSpendOf(context),
    maxTokens: maxTokensOf(context),
    concurrency: concurrencyOf(context, undefined),
    limit: limitOf(context),
    showText: flagOption(context.values, "show-text"),
    isMarking: flagOption(context.values, "mark-anomalies"),
    out: textOption(context.values, "out"),
    reading: {
      from: sinceOf(context, now),
      to: untilOf(context),
      workflow: textOption(context.values, "workflow"),
      includeRunning: flagOption(context.values, "include-running"),
      tenantId: tenantOf(context),
    } satisfies Reading,
  };
  if (options.isMarking && textOption(context.values, "records") !== undefined)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "option --mark-anomalies needs the live history: an export file has no store to mark",
    );
  return options;
}

/**
 * Whether model judges may run, and the warnings on the way: a model judge costs money, so it runs only
 * under a limit and with a sample, and only once the Judge Gate has verified it (a judge that is not
 * reliable throws exit 8).
 */
async function judgingOf(
  context: CommandContext,
  built: BuiltApplication,
  application: Class,
  scorers: readonly SuiteScorer[],
  options: { readonly sample: number; readonly isCapped: boolean },
): Promise<{ readonly modelJudges: boolean; readonly warnings: readonly string[] }> {
  const modelSuites = scorers.filter(
    (scorer) => modelJudgesOf(checkEvalSuite(application, scorer.found.suite)).length > 0,
  );
  if (modelSuites.length === 0) return { modelJudges: false, warnings: [] };
  if (!options.isCapped || options.sample === 0)
    return {
      modelJudges: false,
      warnings: [
        options.isCapped
          ? "model judges are off: --sample is 0"
          : "model judges are off: a model judge costs money and runs only under a limit — give --max-spend <usd> or --max-tokens <n>",
      ],
    };
  const trigger = triggerOf(context);
  const warnings: string[] = [];
  for (const scorer of modelSuites)
    warnings.push(
      ...(await judgeGateOf(context, built, scorer.found, application, trigger)).warnings,
    );
  return { modelJudges: true, warnings };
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
function writtenOf(
  context: CommandContext,
  out: string | undefined,
  scores: readonly TraceScore[],
): string[] {
  if (out === undefined) return [];
  writeOutputFile(context, out, scores.map((score) => `${JSON.stringify(score)}\n`).join(""));
  return [out];
}

/** Reads the records of the reading and scores them; the live history stays open only while it does. */
async function scoredOf(
  context: CommandContext,
  options: ReturnType<typeof optionsOf>,
  scorers: readonly SuiteScorer[],
  modelJudges: boolean,
): Promise<{ readonly summary: TraceScoresSummary; readonly scores: readonly TraceScore[] }> {
  const { maxSpendUsd, maxTokens } = options;
  const meter = new SpendMeter({
    ...(maxSpendUsd === undefined ? {} : { maxSpendUsd: usd(maxSpendUsd) }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  });
  const opened = await openRecordsOf(context, options.reading);
  const scores: TraceScore[] = [];
  try {
    const { history } = opened;
    const summary = await scoreTraces(opened.records, {
      scorers,
      sample: options.sample,
      modelJudges,
      meter,
      showText: options.showText,
      concurrency: options.concurrency,
      onScore: (score) => {
        scores.push(score);
      },
      ...(options.isMarking && history !== undefined
        ? {
            markAnomaly: (record, code) =>
              history.markAnomaly(record.tenantId, record.executionId, {
                code,
                markedAt: new Date().toISOString(),
              }),
          }
        : {}),
    });
    return { summary, scores };
  } finally {
    await opened.close();
  }
}

export async function evalScoreTracesCommand(context: CommandContext): Promise<CommandOutcome> {
  const options = optionsOf(context);
  const loaded = await loadCliApplication(context);
  const chosen = await suitesOf(context, loaded.application);
  const built = await buildOf(context, loaded.application, undefined);
  try {
    const scorers = scorersOf(context, built, chosen);
    const { maxSpendUsd, maxTokens } = options;
    const judging = await judgingOf(context, built, loaded.application, scorers, {
      sample: options.sample,
      isCapped: maxSpendUsd !== undefined || maxTokens !== undefined,
    });
    const { summary, scores } = await scoredOf(context, options, scorers, judging.modelJudges);
    const created = writtenOf(context, options.out, scores);
    const failed = scores.filter((score) => score.passed === false);
    for (const line of [...judging.warnings, ...linesOf(summary, failed, options.limit)])
      context.say(line);
    return {
      result: {
        kind: "agboss.score-traces",
        summary,
        failed: failed.slice(0, options.limit),
        warnings: judging.warnings,
      },
      created,
    };
  } finally {
    await built.app.close();
  }
}
