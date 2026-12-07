import { ComponentKind } from "@agboss/core";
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

/** Whether a replay of the eval cache satisfied the visit (#863); absent means it ran live. */
export const isReplayedStep = (step: EvalStepTrace): boolean => step.isReplayed === true;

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

const liveStepsOf = (trace: EvalRunResult["trace"]): readonly EvalStepTrace[] =>
  trace === undefined
    ? []
    : trajectoriesOf(trace)
        .flatMap((one) => one.steps)
        .filter((step) => !isReplayedStep(step));

const namesOf = (steps: readonly EvalStepTrace[]): ReadonlySet<string> =>
  new Set(steps.map((step) => nodeNameOf(step.component)));

/**
 * The nodes a check of a workflow run asserts (#867, decision 130), over the live steps of the run only: a replay is
 * never asserted. A tool check goes to the nodes that called a tool it names, and — when the case forbids a tool — to
 * every agent that ran (an obedient one did not call it); retrieval to every live agent; a judge to every live
 * step: it judges the run end to end. A variants check checks no node.
 */
export function assertedNodesOf(
  trace: EvalRunResult["trace"],
  kind: AssertionKind,
  expectation: { readonly tools: ReadonlySet<string>; readonly hasForbidden: boolean },
): ReadonlySet<string> {
  const live = liveStepsOf(trace);
  const agents = live.filter((step) => step.kind === ComponentKind.Agent);
  if (kind === "judge") return namesOf(live);
  if (kind === "retrieval") return namesOf(agents);
  const callers = live.filter((step) =>
    step.toolCalls.some((call) => expectation.tools.has(call.tool)),
  );
  return namesOf(expectation.hasForbidden ? [...callers, ...agents] : callers);
}

/** What a case's tool expectations are: the tools they name, and whether any is forbidden. */
export const toolExpectationOf = (
  found: EvalCaseReport,
): { readonly tools: ReadonlySet<string>; readonly hasForbidden: boolean } => ({
  tools: expectedToolsOf(found),
  hasForbidden: (found.expectation?.forbiddenTools.length ?? 0) > 0,
});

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
