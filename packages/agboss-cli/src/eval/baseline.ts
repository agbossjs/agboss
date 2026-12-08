import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CaseComparison,
  type EvalCasePasses,
  type EvalModelUse,
  type EvalParetoBreach,
  type EvalRunComparison,
  type EvalRunReport,
  type EvalSliceComparison,
  type EvalTier,
} from "@agboss/core/eval";
import { flagOption, textOption, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { readBaselineOrRun, type BaselineRead } from "./baseline-read.js";
import { runArtifactInvalid } from "./run-artifact.js";
import { driftLines } from "./drift-cli.js";

/** The baseline `--baseline` names, read and checked; undefined without the option. */
export interface Baseline extends BaselineRead {
  readonly file: string;
}

/** Where a suite's baselines are kept unless `--baseline-dir` says otherwise (#864). */
export const DEFAULT_BASELINE_DIR = "eval-suites/baselines";

/** `<suite>[.<profile>].baseline.json`: the file of a suite's baseline; a profile list `a,b` reads `a+b`. */
export function baselineFileNameOf(suite: string, profile: string | undefined): string {
  const tail = profile === undefined || profile === "" ? "" : `.${profile.replaceAll(",", "+")}`;
  return `${suite}${tail}.baseline.json`;
}

/** The path a suite's baseline has by default: `<--baseline-dir>/<suite>[.<profile>].baseline.json`. */
export function defaultBaselinePathOf(context: CommandContext, suite: string): string {
  const dir = textOption(context.values, "baseline-dir") ?? DEFAULT_BASELINE_DIR;
  return join(dir, baselineFileNameOf(suite, textOption(context.values, "profile")));
}

/** Whether a file is there, as the run reads it from the working directory. */
const existsInCwd = (context: CommandContext, path: string): boolean =>
  existsSync(resolve(context.io.cwd, path));

/**
 * The baseline of the run (#864): the file `--baseline` names, else — unless `--no-baseline` — the
 * suite's own at `<baseline-dir>/<suite>[.<profile>].baseline.json` when it exists. None otherwise: a
 * suite that has never saved one runs with its absolute gates only.
 */
export function baselineOf(
  context: CommandContext,
  suite: string,
  tier: EvalTier,
): Baseline | undefined {
  const given = textOption(context.values, "baseline");
  if (flagOption(context.values, "no-baseline")) {
    if (given !== undefined)
      throw usageError(
        "eval run",
        "usage.option-value",
        "options --baseline and --no-baseline cannot be given together",
      );
    return undefined;
  }
  const file = given ?? defaultBaselinePathOf(context, suite);
  if (given === undefined && !existsInCwd(context, file)) return undefined;
  const read = readBaselineOrRun(context, file, tier);
  if (read.report.suite !== suite)
    throw runArtifactInvalid(file, `a run of ${read.report.suite}, not of ${suite}`);
  return { file, ...read };
}

const VERDICT_TEXT: Readonly<Record<CaseComparison, string>> = {
  [CaseComparison.Regressed]: "regressed",
  [CaseComparison.Improved]: "improved",
  [CaseComparison.Unchanged]: "unchanged",
  [CaseComparison.FlakyOnBaseline]: "flaky-on-baseline (quarantined)",
  [CaseComparison.New]: "new",
  [CaseComparison.Removed]: "removed",
  [CaseComparison.Changed]: "changed (not compared)",
};

const passesText = (passes: EvalCasePasses | undefined): string =>
  passes === undefined
    ? "—"
    : `${String(passes.passed)}/${String(passes.executed)}${passes.executed < passes.planned ? ` of ${String(passes.planned)}` : ""}`;

/** One row per case — baseline, candidate, verdict — and the counts. */
export function comparisonLines(comparison: EvalRunComparison): string[] {
  const rows = comparison.cases.map((found) => [
    found.name,
    passesText(found.baseline),
    passesText(found.candidate),
    VERDICT_TEXT[found.comparison],
  ]);
  const header = ["case", "baseline", "candidate", "verdict"];
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => String(row[column]).length)),
  );
  const table = [header, ...rows].map((row) =>
    row.map((cell, column) => (column === 3 ? cell : cell.padEnd(widths[column] ?? 0))).join("  "),
  );
  return [
    ...table,
    countsLine(comparison),
    ...gateLines(comparison),
    ...driftLines(comparison.drift),
  ];
}

/** The cohorts that fell past their tolerance. */
const regressedSlicesOf = (comparison: EvalRunComparison): readonly EvalSliceComparison[] =>
  comparison.slices?.filter((one) => one.isRegressed) ?? [];

const rateText = (rate: number): string => rate.toFixed(2);

/** One line per cohort that fell past its tolerance, and per Pareto budget the run is over. */
export function gateLines(comparison: EvalRunComparison): string[] {
  const slices = regressedSlicesOf(comparison);
  const pareto = comparison.pareto ?? [];
  return [
    ...slices.map(
      (one) =>
        `slice ${one.cohort}: pass rate ${rateText(one.baselineRate)} → ${rateText(one.candidateRate)} over ${String(one.cases)} case${one.cases === 1 ? "" : "s"}, tolerance ${rateText(one.tolerance)} (regressed)`,
    ),
    ...pareto.map(paretoLine),
  ];
}

function paretoLine(one: EvalParetoBreach): string {
  if (one.baseline === undefined)
    return `pareto ${one.metric}: ${rateText(one.candidate)} of the runs, budget ${rateText(one.limit)} (over)`;
  const delta = ((one.candidate - one.baseline) / one.baseline) * 100;
  return `pareto ${one.metric}: +${delta.toFixed(0)}% over the baseline, budget +${(one.limit * 100).toFixed(0)}% (over)`;
}

/** `1 regressed · 1 quarantined · 1 unchanged`, the verdicts that occur, in the enum's order. */
function countsLine(comparison: EvalRunComparison): string {
  const counts = Object.values(CaseComparison).flatMap((verdict) => {
    const count = comparison.cases.filter((found) => found.comparison === verdict).length;
    const label = verdict === CaseComparison.FlakyOnBaseline ? "quarantined" : verdict;
    return count === 0 ? [] : [`${String(count)} ${label}`];
  });
  return counts.join(" · ");
}

/** The quality failure (exit 5): a case, a cohort or a Pareto budget regressed against the baseline. */
export function regressionFailure(comparison: EvalRunComparison): CliError | undefined {
  const { regressed } = comparison;
  const slices = regressedSlicesOf(comparison);
  const pareto = comparison.pareto ?? [];
  // the cases that regressed are the cause the cohorts and budgets show; the table lists them all
  const parts =
    regressed.length > 0
      ? [
          `${String(regressed.length)} case${regressed.length === 1 ? "" : "s"} regressed against ${comparison.file}: ${regressed.join(", ")}`,
        ]
      : [
          ...(slices.length === 0 ? [] : [slicesText(slices, comparison.file)]),
          ...(pareto.length === 0
            ? []
            : [
                `over the Pareto budget against ${comparison.file}: ${pareto.map(paretoText).join(", ")}`,
              ]),
        ];
  if (parts.length === 0) return undefined;
  const code =
    regressed.length > 0
      ? "eval.regressed"
      : slices.length > 0
        ? "eval.slice-regressed"
        : "eval.pareto-regressed";
  return new CliError("quality", code, parts.join("; "));
}

const slicesText = (slices: readonly EvalSliceComparison[], file: string): string =>
  `${String(slices.length)} cohort${slices.length === 1 ? "" : "s"} fell past ${slices.length === 1 ? "its" : "their"} tolerance against ${file}: ${slices.map((one) => one.cohort).join(", ")}`;

const paretoText = (one: EvalParetoBreach): string => one.metric;

/** `provider/model` (and `@snapshot` when one is pinned), how a use is named in a warning. */
const useText = (use: EvalModelUse | undefined): string =>
  use === undefined
    ? "none"
    : `${use.provider}/${use.model}${use.modelSnapshot === undefined ? "" : `@${use.modelSnapshot}`}`;

/** The components whose model differs between two lists (a component in one only counts). */
function drifted(before: readonly EvalModelUse[], now: readonly EvalModelUse[]) {
  const names = [...new Set([...before, ...now].map((use) => use.component))];
  return names.flatMap((component) => {
    const was = before.find((use) => use.component === component);
    const is = now.find((use) => use.component === component);
    return useText(was) === useText(is) ? [] : [{ component, was, is }];
  });
}

/** What changed in a profile, a model list or a judge list between the baseline and this run. */
function driftOf(
  kind: "model" | "judge",
  before: readonly EvalModelUse[] | undefined,
  now: readonly EvalModelUse[] | undefined,
): string[] {
  // a baseline that kept none (an older compact one) says nothing of them
  if (before === undefined) return [];
  const note =
    kind === "judge" ? " — a changed verdict may be the judge's, not the candidate's" : "";
  return drifted(before, now ?? []).map(
    (found) =>
      `${kind} drift: ${found.component} ran on ${useText(found.was)} in the baseline, on ${useText(found.is)} now${note}`,
  );
}

/**
 * What `--baseline` warns of besides the cases: the profile, the mode, the candidate's models and the judges
 * the baseline ran on that this run did not. A judge that changed is the one that matters — the
 * yardstick moved, so a case that "regressed" or "improved" may only have been judged differently.
 */
export function environmentWarningsOf(baseline: EvalRunReport, run: EvalRunReport): string[] {
  const profile =
    baseline.profile === run.profile
      ? []
      : [
          `the baseline ran on profile ${baseline.profile ?? "none"}, this run on ${run.profile ?? "none"}`,
        ];
  // one baseline file serves a pull request (fast-gate) and a protected ref (stability): the runs are compared anyway, a different
  // measurement is said (decision 137); the cost, tokens and latency are compared per executed run, so k does not move them
  const mode =
    baseline.mode === run.mode
      ? []
      : [
          `the baseline was measured in ${baseline.mode} mode, this run in ${run.mode} mode: the runs are compared anyway`,
        ];
  return [
    ...profile,
    ...mode,
    ...driftOf("model", baseline.models, run.models),
    ...driftOf("judge", baseline.judges, run.judges),
  ];
}
