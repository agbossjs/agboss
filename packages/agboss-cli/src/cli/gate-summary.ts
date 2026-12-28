import { FailureAttribution } from "@agboss/core/internal";
import { problemNextCommandsOf } from "./gate-next-command.js";
import type { GateSummaryInput } from "./gate-summary-input.js";
import type {
  GateFailedCaseVerdict,
  GateProblemSummary,
  GateSuiteEvalVerdict,
} from "./gate-summary-types.js";
import { cellOf, codeOf, tableOf } from "./markdown-cells.js";

/**
 * The Markdown verdict of `gate run` (#1629), for the job summary a reviewer reads first: the stages, what failed and the
 * command that settles it. Pure and offline, over what the gate settled — and over the allowlist of `gate-summary-types.ts`
 * alone: names, codes, enum values and numbers. A check's reason, a case's text, a judge's prose or a hidden case never
 * reaches it, because it is never in what is rendered.
 */

/** The most failed cases the table lists: the rest are counted. */
export const MAX_CASE_ROWS = 100;

/** What each attribution means, in the order the attribution decides them. */
const MEANING: Readonly<Record<FailureAttribution, string>> = {
  [FailureAttribution.JudgeUnreliable]: "the judge that scored it is not reliable",
  [FailureAttribution.SimulatorInvalid]: "the simulator that drove it is invalid",
  [FailureAttribution.SuspectedProviderDrift]: "the provider may have moved (a suspicion)",
  [FailureAttribution.Inconclusive]: "the samples do not decide",
  [FailureAttribution.RegressionDetected]: "the change broke behaviour it did not claim to change",
  [FailureAttribution.AgainstRewrittenExpectation]:
    "judged against an expectation rewritten under an intent",
  [FailureAttribution.UnsignedRewrite]: "the expectation was rewritten and no intent covers it",
};
const UNATTRIBUTED = "unattributed";

/** The rows of the attribution table, in order. */
const KINDS: readonly (FailureAttribution | typeof UNATTRIBUTED)[] = [
  ...Object.values(FailureAttribution),
  UNATTRIBUTED,
];

const modeOf = (input: GateSummaryInput): string =>
  input.asData
    ? " (Trusted Base Verification)"
    : input.trigger === "pull-request"
      ? " (Candidate Stages)"
      : "";

/** The stages, and under `--pr` the ones left to the pull request's own checkout. */
function stagesTable(input: GateSummaryInput): string {
  const rows = input.stages.map((one) => [
    codeOf(one.stage),
    one.status,
    codeOf(String(one.exitCode)),
  ]);
  const left = input.deferred.map((name) => [codeOf(name), "deferred", "-"]);
  return tableOf(["Stage", "Status", "Exit"], [...rows, ...left]);
}

const failedOf = (input: GateSummaryInput): readonly GateFailedCaseVerdict[] =>
  input.verdicts.flatMap((one) => one.failedCases);

/** How many failed cases each attribution holds, and how many a draft intent may cover. */
function attributionTable(failed: readonly GateFailedCaseVerdict[]): string | undefined {
  if (failed.length === 0) return undefined;
  const rows = KINDS.flatMap((kind) => {
    const count = failed.filter((one) => (one.attribution ?? UNATTRIBUTED) === kind).length;
    const meaning =
      kind === UNATTRIBUTED ? "no attribution (a project that signs nothing)" : MEANING[kind];
    return count === 0 ? [] : [[codeOf(kind), String(count), cellOf(meaning)]];
  });
  const drift = failed.filter((one) => one.isIntentDriftSuspected).length;
  const more =
    drift === 0
      ? []
      : [
          [
            codeOf("intentDriftSuspected"),
            String(drift),
            "a draft intent change may cover it: nobody signed it",
          ],
        ];
  return tableOf(["Attribution", "Failed Cases", "Meaning"], [...rows, ...more]);
}

const checksOf = (found: GateFailedCaseVerdict): string =>
  found.failedChecks.length === 0 ? "-" : found.failedChecks.map(codeOf).join(", ");

/** The failed cases, the first `MAX_CASE_ROWS` of them. */
function casesTable(failed: readonly GateFailedCaseVerdict[]): string | undefined {
  if (failed.length === 0) return undefined;
  const rows = failed
    .slice(0, MAX_CASE_ROWS)
    .map((one) => [
      codeOf(`${one.suite} / ${one.caseName}`),
      checksOf(one),
      one.attribution === undefined ? UNATTRIBUTED : codeOf(one.attribution),
      codeOf(one.nextCommand),
    ]);
  const rest = failed.length - MAX_CASE_ROWS;
  const table = tableOf(["Suite / Case", "Failed Checks", "Attribution", "Next Step"], rows);
  return rest > 0 ? `${table}\n\n… and ${String(rest)} more` : table;
}

/** What each suite ran and cost. */
const suitesTable = (verdicts: readonly GateSuiteEvalVerdict[]): string | undefined =>
  verdicts.length === 0
    ? undefined
    : tableOf(
        ["Suite", "Cases", "Passed", "Failed", "Spent"],
        verdicts.map((one) => [
          codeOf(one.suite),
          String(one.totalCases),
          String(one.passedCases),
          String(one.failedCases.length),
          `$${one.spentUsd.toFixed(4)}`,
        ]),
      );

/** What the approvals and the other gate stages found, and the commands that settle each. */
function problemsTable(problems: readonly GateProblemSummary[]): string | undefined {
  if (problems.length === 0) return undefined;
  const rows = problems.map((one) => [
    codeOf(one.file),
    codeOf(one.code),
    one.itemId === undefined ? "-" : codeOf(one.itemId),
    problemNextCommandsOf(one).map(codeOf).join("<br>"),
  ]);
  return tableOf(["File", "Code", "Item", "Next Step"], rows);
}

/** The hidden set's finding and the model switch's regressed suites: aggregates only. */
function aggregates(input: GateSummaryInput): readonly string[] {
  const { holdout } = input;
  const gap =
    holdout === undefined
      ? []
      : [
          `Holdout: ${codeOf(holdout.code)}${holdout.suite === undefined ? "" : ` on ${codeOf(holdout.suite)}`}${holdout.gap === undefined ? "" : `, gap ${String(holdout.gap)}`}${holdout.holdoutMaxGap === undefined ? "" : ` (allowed ${String(holdout.holdoutMaxGap)})`}`,
        ];
  const switched = input.switched.map(
    (one) => `Model switch regressed ${codeOf(one.suite)}: ${String(one.cases)} case(s)`,
  );
  return [...gap, ...switched];
}

/** A passed `--pr` step, folded: the next step's verdict is what a reviewer reads. */
function folded(input: GateSummaryInput): string {
  const left =
    input.deferred.length === 0
      ? ""
      : ` (deferred to candidate step: ${input.deferred.map(cellOf).join(", ")})`;
  return [
    "<details>",
    `<summary>✅ <strong>AGBoss Gate — ${cellOf(input.trigger)}${modeOf(input)}</strong> · passed${left}</summary>`,
    "",
    tableOf(
      ["Stage", "Status", "Exit"],
      input.stages.map((one) => [codeOf(one.stage), one.status, codeOf(String(one.exitCode))]),
    ),
    "",
    "</details>",
    "",
  ].join("\n");
}

/** The summary of a settled gate, ready to append to a job summary or a file. */
export function renderGateSummary(input: GateSummaryInput): string {
  const isPassed = input.code === undefined;
  if (isPassed && input.asData) return folded(input);
  const failed = failedOf(input);
  const heading = isPassed
    ? `## ✅ AGBoss Gate — ${cellOf(input.trigger)}${modeOf(input)} (passed)`
    : `## ❌ AGBoss Gate — ${cellOf(input.trigger)}${modeOf(input)} (exit ${String(input.exitCode)}: ${codeOf(
        input.code ??
          // Stryker disable next-line StringLiteral: unreachable because isPassed checked input.code === undefined
          "",
      )})`;
  const parts = [
    stagesTable(input),
    suitesTable(input.verdicts),
    attributionTable(failed),
    casesTable(failed),
    problemsTable(input.problems),
    ...aggregates(input),
  ];
  return `${[heading, ...parts.filter((one) => one !== undefined)].join("\n\n")}\n`;
}
