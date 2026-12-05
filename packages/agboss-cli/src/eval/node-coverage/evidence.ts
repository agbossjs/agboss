import {
  type EvalCaseReport,
  type EvalPassOutcome,
  type EvalRunReport,
  type EvalRunResult,
  type EvalStepTrace,
} from "@agboss/core/eval";
import {
  branchesOf,
  assertedNodesOf,
  toolExpectationOf,
  isReplayedStep,
  nodeNameOf,
  ranChecksOf,
  trajectoriesOf,
  type AssertionKind,
} from "./attribution.js";

export { isReplayedStep, nodeNameOf, type AssertionKind };

/**
 * What a run saw of each node, case by case (#867): the figures `agboss eval coverage` unions across suites.
 * They are read from a run artifact (`eval run --report`) or from a baseline, which keeps the same figures per case
 * (`nodes` and `branches` of a compact case), so one reader serves both.
 */

/** One node over one case's executed runs. */
export interface CaseNodeFigures {
  /** Visits of the node in the runs' last turns (a suite of one node: one per run). */
  readonly visits: number;
  /** Of them, visits a replay satisfied (`#863`): the rest ran live. */
  readonly replayed: number;
  /** What the visits cost, in USD, and in tokens. */
  readonly usd: number;
  /** Tokens in and out together; a suite of one node keeps no split. */
  readonly tokens: number;
  /** The same split into what the node read and what it wrote; none where no trace kept the model calls. */
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** The mean time of a visit; none where no trace measured it (a suite of one node keeps none). */
  readonly latencyMs?: number;
  /** Visits in which an answer or a tool's arguments failed validation and were asked again; none where nothing measured it. */
  readonly retries?: number;
  /** Visits in which a judge of the node's replies asked for another attempt; none where nothing measured it. */
  readonly judgeRetries?: number;
  /** The checks that ran (none skipped) and were attributed to this node, by what they checked. */
  readonly assertions: Readonly<Partial<Record<AssertionKind, number>>>;
}

/** What one case showed over its executed runs. */
export interface CaseEvidence {
  readonly planned: number;
  readonly executed: number;
  readonly skipped: number;
  readonly passed: number;
  readonly failed: number;
  readonly passAtK: EvalPassOutcome;
  readonly passHatK: EvalPassOutcome;
  /** `<dimension>:<value>`, the suite's `*` always. */
  readonly cohorts: readonly string[];
  readonly nodes: Readonly<Record<string, CaseNodeFigures>>;
  /** The branches its runs took, `<router>><target>`, sorted. */
  readonly branches: readonly string[];
}

const stepMs = (step: EvalStepTrace): number =>
  Math.max(0, new Date(step.endedAt).getTime() - new Date(step.startedAt).getTime());

const inputOf = (step: EvalStepTrace): number =>
  step.modelCalls.reduce((sum, call) => sum + call.inputTokens, 0);

const outputOf = (step: EvalStepTrace): number =>
  step.modelCalls.reduce((sum, call) => sum + call.outputTokens, 0);

const isRetried = (step: EvalStepTrace): boolean =>
  step.validationAttempts > 0 || step.toolCalls.some((call) => call.validationAttempts > 0);

const isJudgeRetried = (step: EvalStepTrace): boolean =>
  step.judgeVerdicts.some((verdict) => verdict.attempt > 0);

interface Tally {
  visits: number;
  replayed: number;
  usd: number;
  tokens: number;
  input: number;
  output: number;
  latency: number;
  measured: number;
  retries: number;
  judgeRetries: number;
  assertions: Partial<Record<AssertionKind, number>>;
}

const emptyTally = (): Tally => ({
  visits: 0,
  replayed: 0,
  usd: 0,
  tokens: 0,
  input: 0,
  output: 0,
  latency: 0,
  measured: 0,
  retries: 0,
  judgeRetries: 0,
  assertions: {},
});

function tallyOf(tallies: Map<string, Tally>, node: string): Tally {
  const found = tallies.get(node);
  if (found !== undefined) return found;
  const made = emptyTally();
  tallies.set(node, made);
  return made;
}

const addAssertions = (tally: Tally, kinds: readonly AssertionKind[]): void => {
  for (const kind of kinds) tally.assertions[kind] = (tally.assertions[kind] ?? 0) + 1;
};

/** One run of a workflow suite: the visits of its last turn, and every check that ran, attributed to the nodes it asserts. */
function addWorkflowRun(
  tallies: Map<string, Tally>,
  result: EvalRunResult,
  expectation: ReturnType<typeof toolExpectationOf>,
): void {
  if (result.trace !== undefined)
    for (const step of trajectoriesOf(result.trace).flatMap((one) => one.steps)) {
      const tally = tallyOf(tallies, nodeNameOf(step.component));
      tally.visits += 1;
      if (isReplayedStep(step)) tally.replayed += 1;
      tally.usd += step.spentUsd;
      tally.input += inputOf(step);
      tally.output += outputOf(step);
      tally.tokens += inputOf(step) + outputOf(step);
      tally.latency += stepMs(step);
      tally.measured += 1;
      if (isRetried(step)) tally.retries += 1;
      if (isJudgeRetried(step)) tally.judgeRetries += 1;
    }
  for (const kind of ranChecksOf(result))
    for (const node of assertedNodesOf(result.trace, kind, expectation))
      addAssertions(tallyOf(tallies, node), [kind]);
}

/** One run of a suite of one node: one visit of the target, what the run cost, every check that ran. */
function addNodeRun(tallies: Map<string, Tally>, node: string, result: EvalRunResult): void {
  const tally = tallyOf(tallies, node);
  tally.visits += 1;
  tally.usd += result.executionUsd;
  tally.tokens += result.executionTokens ?? 0;
  // a run the eval cache satisfied (#863) ran no model: it is a replayed visit and asserts nothing live
  if (result.isReplayed === true) tally.replayed += 1;
  else addAssertions(tally, ranChecksOf(result));
}

/** Figures a baseline can keep without a diff of noise: dollars to six digits, whole tokens and milliseconds. */
const figuresOf = (tally: Tally): CaseNodeFigures => ({
  visits: tally.visits,
  replayed: tally.replayed,
  usd: Number(tally.usd.toFixed(6)),
  tokens: Math.round(tally.tokens),
  ...(tally.measured === 0
    ? {}
    : { inputTokens: Math.round(tally.input), outputTokens: Math.round(tally.output) }),
  ...(tally.measured === 0 ? {} : { latencyMs: Math.round(tally.latency / tally.measured) }),
  ...(tally.measured === 0 ? {} : { retries: tally.retries, judgeRetries: tally.judgeRetries }),
  assertions: Object.fromEntries(
    Object.entries(tally.assertions).sort(([a], [b]) => (a < b ? -1 : 1)),
  ),
});

/**
 * What one case showed of each node and of each branch (#867): over the runs that executed (a skipped run
 * showed nothing). `target` is the node of a suite of one node (`EvalRunReport.target`), none for a workflow suite.
 */
export function caseNodesOf(
  found: EvalCaseReport,
  target: string | undefined,
): Pick<CaseEvidence, "nodes" | "branches"> {
  const tallies = new Map<string, Tally>();
  const expectation = toolExpectationOf(found);
  for (const result of found.runResults) {
    if (target === undefined) addWorkflowRun(tallies, result, expectation);
    else addNodeRun(tallies, target, result);
  }
  const branches = [
    ...new Set(found.runResults.flatMap((result) => branchesOf(result, target))),
  ].sort();
  const nodes = Object.fromEntries(
    [...tallies]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, tally]) => [name, figuresOf(tally)]),
  );
  return { nodes, branches };
}

/** The evidence of every case of a run artifact, by the case's name. */
export function evidenceOfReport(report: EvalRunReport): Readonly<Record<string, CaseEvidence>> {
  const target = report.target?.name;
  return Object.fromEntries(
    report.cases.map((found) => [
      found.name,
      {
        planned: found.planned,
        executed: found.executed,
        skipped: found.skipped,
        passed: found.passed,
        failed: found.failed,
        passAtK: found.passAtK,
        passHatK: found.passHatK,
        cohorts: found.cohorts ?? ["*"],
        ...caseNodesOf(found, target),
      } satisfies CaseEvidence,
    ]),
  );
}
