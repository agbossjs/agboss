import {
  CheckStatus,
  EvalCheckKind,
  type EvalCaseReport,
  type EvalCheckResult,
  type EvalRunResult,
  type EvalStepTrace,
  type EvalTrajectory,
} from "@agboss/core/eval";

/** What in a run artifact a node is credited with: its name, its replayed visits, the checks and branches (#867). */

/** What an assertion checked: a route or a tool (`trajectory`), the case's retrieval expectations, a judge. */
export type AssertionKind = "trajectory" | "retrieval" | "judge";

/** The marker of a step a replay satisfied (`#863`); absent means it ran live. */
export const isReplayedStep = (step: EvalStepTrace): boolean =>
  Reflect.get(step, "isReplayed") === true;

const COPY = /#\d+$/u;

/** A node as the graph names it: a copy's `critic-agent#2` is `critic-agent`. */
export const nodeNameOf = (id: string): string => id.replace(COPY, "");

export const trajectoriesOf = (trace: EvalTrajectory): readonly EvalTrajectory[] => [
  trace,
  ...trace.children.flatMap(trajectoriesOf),
];

const KIND_OF: Readonly<Partial<Record<EvalCheckKind, AssertionKind>>> = {
  [EvalCheckKind.Tools]: "trajectory",
  [EvalCheckKind.Retrieval]: "retrieval",
  [EvalCheckKind.Judge]: "judge",
};

/** The checks of a run that ran, by what they checked; a variants check checks no node. */
export const ranChecksOf = (result: EvalRunResult): readonly AssertionKind[] =>
  result.checks.flatMap((check: EvalCheckResult) => {
    const kind = KIND_OF[check.kind];
    return kind === undefined || check.status === CheckStatus.Skipped ? [] : [kind];
  });

/** The tools a case's expectations name. */
export const expectedToolsOf = (found: EvalCaseReport): ReadonlySet<string> =>
  new Set([
    ...(found.expectation?.requiredTools.map((one) => one.tool) ?? []),
    ...(found.expectation?.forbiddenTools ?? []),
    ...(found.expectation?.invariantTools ?? []),
  ]);

/** The nodes a run's trace visited, by the tools they called among `tools`. */
export function callersOf(
  trace: EvalRunResult["trace"],
  tools: ReadonlySet<string>,
): ReadonlySet<string> {
  if (trace === undefined) return new Set();
  return new Set(
    trajectoriesOf(trace)
      .flatMap((one) => one.steps)
      .filter((step) => step.toolCalls.some((call) => tools.has(call.tool)))
      .map((step) => nodeNameOf(step.component)),
  );
}

/** The branches one run took: the router a suite of one node targets and what it chose, or the consecutive pairs of a workflow's path. */
export function branchesOf(result: EvalRunResult, target: string | undefined): readonly string[] {
  const route = (result.observed?.route ?? []).map(nodeNameOf);
  if (target !== undefined) {
    const [chosen] = route;
    return chosen === undefined ? [] : [`${target}>${chosen}`];
  }
  return route.flatMap((from, index) => {
    const to = route[index + 1];
    return to === undefined ? [] : [`${from}>${to}`];
  });
}
