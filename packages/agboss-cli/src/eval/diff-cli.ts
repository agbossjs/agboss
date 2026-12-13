import type { EvalCaseReport, EvalRunReport } from "@agboss/core/eval";
import { compareEvalRuns } from "@agboss/core/internal";
import { type CommandContext, type CommandOutcome } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { comparisonLines, regressionFailure } from "./baseline.js";
import { readBaselineOrRun } from "./baseline-read.js";
import { checkpointsOf, snapshotsOf, type CheckpointPoint } from "./diff-checkpoints.js";
import { tierOf } from "./run-options.js";

/**
 * `agboss eval diff <base.json> <candidate.json> [--base-snapshot <file> --candidate-snapshot <file>] [--json]` (#1031, #1465): two
 * saved runs or compact baselines of one suite compared at the workflow's boundary — `WorkflowStart → WorkflowFinish` — so a
 * refactoring that split or merged graph nodes still compares: every case by name against the same case, the cohorts' pass
 * rates (an invariant's falls by nothing), the cost, tokens, latency (p50, p95) and retry rate of the whole. Exit 5 on a
 * regression. With the two builds' snapshots (`agboss describe --json`, or `agboss snapshots export` for the base: it says how many
 * executions rest where) it also reads, for each point where an execution of the base build rests, whether the candidate
 * can continue it — the relation of #1465, never a hash. Nothing runs; no application is loaded; nothing is read of a case but its
 * name, its hashes and its figures.
 */

const COMMAND = "eval diff";

/** The whole of a run's figures. */
export interface BoundaryFigures {
  readonly cases: number;
  readonly usd: number;
  readonly tokens: number;
  readonly latencyP50Ms: number | null;
  readonly latencyP95Ms: number | null;
  readonly retryRate: number;
}

/** The result of `eval diff`. */
export interface EvalDiffResult {
  readonly base: BoundaryFigures;
  readonly candidate: BoundaryFigures;
  readonly comparison: ReturnType<typeof compareEvalRuns>;
  /**
   * Which resting points of the base build the candidate can continue (#1465). A report only: it never changes the exit code of
   * `eval diff` — a compatibility gate is `agboss check --against`, one layer, one code (6).
   */
  readonly compatibility?: {
    readonly points: readonly CheckpointPoint[];
    readonly gate: "agboss check --against <snapshot>";
  };
}

/** The `p`th percentile by nearest rank. */
function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? null;
}

/** The figures of a run over the cases that ran, each case's mean counted once per run it executed. */
export function figuresOf(report: Pick<EvalRunReport, "cases">): BoundaryFigures {
  const ran = report.cases.filter(
    (one): one is EvalCaseReport & { metrics: NonNullable<EvalCaseReport["metrics"]> } =>
      one.metrics !== undefined && one.executed > 0,
  );
  const runs = ran.reduce((sum, one) => sum + one.executed, 0);
  const total = (pick: (one: (typeof ran)[number]) => number): number =>
    ran.reduce((sum, one) => sum + pick(one) * one.executed, 0);
  const latencies = ran.flatMap((one) =>
    one.metrics.latencyMs === undefined ? [] : [one.metrics.latencyMs],
  );
  return {
    cases: report.cases.length,
    usd: total((one) => one.metrics.usd),
    tokens: total((one) => one.metrics.tokens),
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    retryRate: runs === 0 ? 0 : total((one) => one.metrics.retryRate) / runs,
  };
}

const figuresLine = (name: string, one: BoundaryFigures): string =>
  `${name}: ${String(one.cases)} cases, $${one.usd.toFixed(4)}, ${String(Math.round(one.tokens))} tokens, latency p50 ${one.latencyP50Ms === null ? "-" : `${String(Math.round(one.latencyP50Ms))}ms`} p95 ${one.latencyP95Ms === null ? "-" : `${String(Math.round(one.latencyP95Ms))}ms`}, retries ${one.retryRate.toFixed(2)}`;

/** The two runs, of one suite. */
function runsOf(context: CommandContext): {
  base: EvalRunReport;
  candidate: EvalRunReport;
  basePath: string;
} {
  const [, basePath, candidatePath, ...extra] = context.positionals;
  if (basePath === undefined || candidatePath === undefined || extra.length > 0)
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      "expected agboss eval diff <base.json> <candidate.json>",
    );
  const tier = tierOf(context);
  const base = readBaselineOrRun(context, basePath, tier).report;
  const candidate = readBaselineOrRun(context, candidatePath, tier).report;
  if (base.suite !== candidate.suite)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `the two runs are of different suites (${base.suite}, ${candidate.suite}): a diff compares one suite across two builds`,
    );
  return { base, candidate, basePath };
}

/** The resting points `--base-snapshot` and `--candidate-snapshot` ask about; none when neither is given. */
function checkpointsFor(context: CommandContext): readonly CheckpointPoint[] | undefined {
  const before = snapshotsOf(context, "base-snapshot");
  const after = snapshotsOf(context, "candidate-snapshot");
  if (before === undefined && after === undefined) return undefined;
  const [next, ...more] = after ?? [];
  if (before === undefined || next === undefined)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "--base-snapshot and --candidate-snapshot come together",
    );
  if (more.length > 0)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "--candidate-snapshot names one build: a file of `agboss describe --json`",
    );
  return checkpointsOf(before, next);
}

const pointLine = (point: CheckpointPoint): string =>
  `${point.isContinuable ? "continues" : "cannot continue"}: ${point.workflow} › ${point.node}${point.resting === undefined ? "" : ` (${String(point.resting)} resting)`}${point.problems.map((one) => `\n  [${one.code}] ${one.message}`).join("")}`;

export function evalDiffCommand(context: CommandContext): Promise<CommandOutcome> {
  const { base, candidate, basePath } = runsOf(context);
  const comparison = compareEvalRuns(base, candidate, basePath);
  const checkpoints = checkpointsFor(context);
  const result: EvalDiffResult = {
    base: figuresOf(base),
    candidate: figuresOf(candidate),
    comparison,
    ...(checkpoints === undefined
      ? {}
      : { compatibility: { points: checkpoints, gate: "agboss check --against <snapshot>" } }),
  };
  for (const line of comparisonLines(comparison)) context.say(line);
  context.say(figuresLine("base", result.base));
  context.say(figuresLine("candidate", result.candidate));
  for (const point of checkpoints ?? []) context.say(pointLine(point));
  const failure = regressionFailure(comparison);
  return Promise.resolve({ result, ...(failure === undefined ? {} : { failure }) });
}
