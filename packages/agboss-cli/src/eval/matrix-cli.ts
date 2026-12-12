import { JudgeGateTrigger } from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import { textOption, type CommandContext, type CommandOutcome } from "../cli/context.js";
import { concurrencyOf, runOptionsOf, runsOf } from "./run-options.js";
import { isGateSkipped, triggerOf } from "./judge-gate-cli.js";
import { attestedOfRun, runReplayTtlOf } from "./replay-cli.js";
import { rootOf } from "./surfaces-cli.js";
import { budgetFailureOf } from "./matrix-budget.js";
import { matrixLines } from "./matrix-lines.js";
import { profilesOf } from "./matrix-profiles.js";
import { matrixReportOf, type MatrixReport } from "./matrix-report.js";
import { checkSuiteOptions, suitesOf } from "./matrix-suites.js";
import { writeOutputFile } from "./output-file.js";
import { buildProfiles, closeProfiles, runMatrix, type MatrixRan } from "./run-matrix.js";

/**
 * `agboss eval matrix --profiles <base,cand1[,cand2…]> [--suite <name> | --workflow <name> | --all | --affected [<ref>]]
 * [--tier <core|full>] [--runs <k>] [--mode <fast-gate|stability>] [--concurrency <n>] [--max-spend <usd>]
 * [--max-tokens <n>] [--report <file.json>]` (#1476): the same suites under a base profile and one or more candidates in one
 * run, on one `SpendMeter` shared by every profile, suite, judge and variant — pass@k, pass^k, cost, tokens and latency side
 * by side, each candidate against the first profile, cohort by cohort. A diagnostic: it exits 0 with the regressions in
 * `comparisons`; the cap stopping it is exit 8 (`eval.budget-exceeded`), and no baseline is read or written.
 */

/** The result of `eval matrix` under `--json`: the report, and what the shared meter counted. */
export interface EvalMatrixResult extends MatrixReport {
  readonly budget?: MatrixRan["budget"];
}

/** The report's file under `--report`: the result and every run's artifact, as `eval show` reads one. */
function reportFileOf(result: EvalMatrixResult, ran: MatrixRan): string {
  const runs = ran.runs.flatMap((one) =>
    one.reports.map((report) => ({ profile: one.profile, suite: report.suite, report })),
  );
  return `${JSON.stringify({ ...result, runs }, null, 2)}\n`;
}

export async function evalMatrixCommand(context: CommandContext): Promise<CommandOutcome> {
  // every option is read before anything is loaded or built: a usage error costs nothing
  const profiles = profilesOf(context);
  checkSuiteOptions(context);
  runOptionsOf(context, runsOf(context), undefined);
  const concurrency = concurrencyOf(context, undefined);
  isGateSkipped(context);
  const loaded = await loadCliApplication(context);
  // every profile builds before a model is called: a name that is no profile ends the matrix at $0
  const builds = await buildProfiles(context, loaded.application, profiles);
  try {
    const trigger: JudgeGateTrigger = triggerOf(context);
    const [base] = builds;
    if (base === undefined) throw new Error("a matrix has a base profile");
    const chosen = await suitesOf(context, loaded, base.built, trigger);
    for (const name of chosen.skipped)
      context.say(`skipped: ${name} — a suite of one node runs on no application, no profile`);
    const root = rootOf(context, loaded.path.file);
    const attested = attestedOfRun(context, root, trigger);
    const ran = await runMatrix({
      context,
      loaded,
      builds,
      suites: chosen.suites,
      concurrency,
      trigger,
      replay: { ttlMs: runReplayTtlOf(context, root, trigger, attested), attested },
    });
    const report = matrixReportOf(ran.runs);
    const result: EvalMatrixResult = {
      ...report,
      ...(ran.budget === undefined ? {} : { budget: ran.budget }),
    };
    matrixLines(report).forEach(context.say);
    const path = textOption(context.values, "report");
    if (path !== undefined) {
      writeOutputFile(context, path, reportFileOf(result, ran));
      context.say(`report → ${path}`);
    }
    const failure = budgetFailureOf(ran.budget, ran.runs);
    return {
      result,
      ...(path === undefined ? {} : { created: [path] }),
      warnings: ran.runs.flatMap((one) => one.warnings),
      ...(failure === undefined ? {} : { failure }),
    };
  } finally {
    await closeProfiles(builds);
  }
}
