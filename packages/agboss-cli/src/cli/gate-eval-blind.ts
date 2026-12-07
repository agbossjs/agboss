import type { EvalRunReport } from "@agboss/core/eval";
import { evidenceOfReport } from "../eval/node-coverage/evidence.js";
import type { SuiteEvidence } from "../eval/node-coverage/model.js";
import { baselineEvidenceOf } from "../eval/node-coverage/sources.js";
import { blindNodeProblems, noBlindNodesRequired, projectCoverageOf } from "./check-coverage.js";
import { problemBlock } from "./check-problems.js";
import type { CommandContext } from "./context.js";
import { CliError } from "./errors.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/** What the stage's own run is called in the coverage report. */
const STAGE_RUN = "gate run eval stage";

/**
 * The evidence coverage reads at the end of the stage: this run's fresh reports, and the committed baselines of the suites
 * it did not run; the baselines of the suites it did run are what the fresh reports are compared with.
 */
export function evidenceOfStage(
  context: CommandContext,
  reports: readonly EvalRunReport[],
  suites: readonly string[],
): { readonly evidence: readonly SuiteEvidence[]; readonly previous: readonly SuiteEvidence[] } {
  const baselineOf = (suite: string): SuiteEvidence | readonly SuiteEvidence[] =>
    baselineEvidenceOf(context, suite) ?? [];
  const ran = new Set(reports.map((one) => one.suite));
  return {
    evidence: [
      ...reports
        .filter((one) => suites.includes(one.suite))
        .map((one): SuiteEvidence => ({
          suite: one.suite,
          source: "run-artifact",
          file: STAGE_RUN,
          cases: evidenceOfReport(one),
        })),
      ...suites.filter((suite) => !ran.has(suite)).flatMap(baselineOf),
    ],
    previous: suites.filter((suite) => ran.has(suite)).flatMap(baselineOf),
  };
}

/**
 * The blind-node check at the end of the stage (#867, decision 130): the coverage of the application over this run's fresh
 * reports and the committed baselines of the suites it did not run, so a change that adds a node and its approved case is
 * judged by the run that proves the case, not by the old baseline. Exit 7, `[eval.blind-nodes]`.
 */
export async function blindNodesOf(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  reports: readonly EvalRunReport[],
): Promise<CliError | undefined> {
  if (!noBlindNodesRequired(policy, trigger)) return undefined;
  const coverage = await projectCoverageOf(context, (suites) =>
    evidenceOfStage(context, reports, suites),
  );
  const problems = blindNodeProblems("gates.yaml", coverage);
  problems.forEach((problem) => {
    context.say(problemBlock(problem));
  });
  return problems.length === 0
    ? undefined
    : new CliError(
        "gate",
        "eval.blind-nodes",
        `${String(problems.length)} gate problem(s): the eval stage left nodes without approved live semantic coverage (gates.yaml eval.noBlindNodes)`,
      );
}
