import type { WorstCase, WorstCaseChild } from "../flow/analyse/worst-case.js";
import type { TreeBounds } from "./worst-bounds.js";
import { NOT_COUNTED } from "./worst-bounds.js";

/**
 * The worst case of one call of a start, as `agboss check` and `agboss describe` print it (#268
 * AC5): four numbers, each with how it is made up — from the decorators only, no project code runs.
 *
 * ```
 * Worst case of one screening-workflow-start call
 *   workflow executions     51   1 screening-workflow + 50 company-check-workflow (maxItems 50)
 *   at the same time        5    1 screening-workflow + 4 company-check-workflow (maxConcurrency 4)
 *   steps  512  12 in screening-workflow (maxSteps) + 50 × 10 in company-check-workflow (maxSteps)
 *   nesting depth           2    screening-workflow → company-check-workflow
 * ```
 */

/** What a row counts. */
export enum WorstCaseMeasure {
  Executions = "workflow executions",
  ConcurrentExecutions = "at the same time",
  Steps = "steps",
  /** The longest the steps of the whole tree can take, in seconds (#1462). */
  Time = "seconds",
  /** The longest rollback of the tree, in seconds: the sum of the undo actions' timeouts along the longest path (S6, #1462). */
  Rollback = "rollback seconds",
  /** The most output tokens — completion and reasoning — the model calls of the tree can bill (#1462). */
  Tokens = "output tokens",
  Depth = "nesting depth",
}

/** One row of the report: what it counts, the number, and how the number is made up. */
export interface WorstCaseRow {
  readonly measure: WorstCaseMeasure;
  readonly total: number;
  readonly madeUp: string;
}

/** One workflow's share of a number: how many of it, and the limits along the way that say so. */
interface Share {
  readonly workflow: string;
  readonly multiplier: number;
  readonly limits: readonly string[];
  readonly worst: WorstCase;
}

const limitsText = (limits: readonly string[]): string =>
  limits.length === 0 ? "" : ` (${limits.join(" × ")})`;

/** `maxItems 50` for a per-item launch; nothing for one child. */
const countLimit = (child: WorstCaseChild): readonly string[] =>
  child.maxItems === undefined ? [] : [`maxItems ${String(child.maxItems)}`];

/** What bounds how many children of an edge run at once: `maxConcurrency`, else `maxItems`. */
function atOnceLimit(child: WorstCaseChild): readonly string[] {
  if (child.maxConcurrency !== undefined && child.maxConcurrency < child.count)
    return [`maxConcurrency ${String(child.maxConcurrency)}`];
  return countLimit(child);
}

/** Every execution of the tree: the call itself, then each child edge's, depth first. */
function executionShares(
  worst: WorstCase,
  multiplier = 1,
  limits: readonly string[] = [],
): Share[] {
  return [
    { workflow: worst.workflow, multiplier, limits, worst },
    ...worst.children.flatMap((child) =>
      executionShares(child.worst, multiplier * child.count, [...limits, ...countLimit(child)]),
    ),
  ];
}

/** The child edge with the most executions at once: the one the number is made of. */
const widestChild = (worst: WorstCase): WorstCaseChild | undefined =>
  worst.children.reduce<WorstCaseChild | undefined>(
    (widest, child) =>
      widest === undefined ||
      child.atOnce * child.worst.concurrentExecutions >
        widest.atOnce * widest.worst.concurrentExecutions
        ? child
        : widest,
    undefined,
  );

/** The executions at the same time: the call itself, then the widest child edge's, depth first. */
function concurrentShares(
  worst: WorstCase,
  multiplier = 1,
  limits: readonly string[] = [],
): Share[] {
  const widest = widestChild(worst);
  return [
    { workflow: worst.workflow, multiplier, limits, worst },
    ...(widest === undefined
      ? []
      : concurrentShares(widest.worst, multiplier * widest.atOnce, [
          ...limits,
          ...atOnceLimit(widest),
        ])),
  ];
}

/** The deepest chain of child edges below the call. */
function deepestChain(worst: WorstCase): readonly WorstCaseChild[] {
  const deepest = worst.children.find((child) => child.worst.depth + 1 === worst.depth);
  return deepest === undefined ? [] : [deepest, ...deepestChain(deepest.worst)];
}

const sharesText = (shares: readonly Share[]): string =>
  shares
    .map((share) => `${String(share.multiplier)} ${share.workflow}${limitsText(share.limits)}`)
    .join(" + ");

/** `12 in screening-workflow (maxSteps)`, `50 × 10 in company-check-workflow (longest path)`. */
function stepsText(shares: readonly Share[]): string {
  return shares
    .map((share) => {
      const per = String(share.worst.steps);
      const times = share.multiplier === 1 ? per : `${String(share.multiplier)} × ${per}`;
      const bound = share.worst.isStepsCapped ? "maxSteps" : "longest path";
      return `${times} in ${share.workflow} (${bound})`;
    })
    .join(" + ");
}

/** `screening-workflow → company-check-workflow`, `(maxDepth 3)` when a level is the workflow again. */
function depthText(worst: WorstCase, maxDepth: number | undefined): string {
  const chain = deepestChain(worst);
  const names = [worst.workflow, ...chain.map((child) => child.worst.workflow)].join(" → ");
  const isRecursive = chain.some((child) => child.isRecursive);
  return isRecursive && maxDepth !== undefined ? `${names} (maxDepth ${String(maxDepth)})` : names;
}

/** What the root workflow's limits add to the report. */
export interface WorstCaseLimits {
  /** `@Workflow({ executionLimits: { maxConcurrency } })` of the root: how many of the tree work at once (#264). */
  readonly maxConcurrency: number;
  /** `@Workflow({ executionLimits: { maxDepth } })` of a recursive root. */
  readonly maxDepth?: number;
  /** The worst case of the start in time and tokens, when the assembly gives it (#1462). */
  readonly bounds?: TreeBounds;
}

/** `— at most 4 at work at once (maxConcurrency 4)` when the tree's cap is lower. */
const atWorkText = (worst: WorstCase, limits: WorstCaseLimits): string =>
  worst.children.length > 0 && limits.maxConcurrency < worst.concurrentExecutions
    ? ` — at most ${String(limits.maxConcurrency)} at work at once (maxConcurrency ${String(limits.maxConcurrency)})`
    : "";

/** `1 h 4 min 5 s`: whole seconds as a person reads them. */
function spanText(seconds: number): string {
  const parts = [
    [Math.floor(seconds / 3600), "h"],
    [Math.floor((seconds % 3600) / 60), "min"],
    [seconds % 60, "s"],
  ] as const;
  const shown = parts
    .filter(([amount]) => amount > 0)
    .map(([amount, unit]) => `${String(amount)} ${unit}`);
  return shown.length === 0 ? "0 s" : shown.join(" ");
}

/** The rows of the worst case in time and tokens; none when a child's bounds are not known. */
function boundRows(bounds: TreeBounds | undefined): readonly WorstCaseRow[] {
  if (bounds?.time === undefined || bounds.tokens === undefined) return [];
  const seconds = Math.ceil(bounds.time / 1000);
  return [
    {
      measure: WorstCaseMeasure.Time,
      total: seconds,
      madeUp: `${spanText(seconds)} · ${bounds.parts.join("; ")}`,
    },
    {
      measure: WorstCaseMeasure.Tokens,
      total: bounds.tokens,
      madeUp: bounds.tokenParts.join("; "),
    },
    ...(bounds.rollback === undefined || bounds.rollback === 0
      ? []
      : [
          {
            measure: WorstCaseMeasure.Rollback,
            total: Math.ceil(bounds.rollback / 1000),
            madeUp: `${spanText(Math.ceil(bounds.rollback / 1000))} · the undo actions' timeouts along the longest path`,
          },
        ]),
  ];
}

/** The rows of one start's worst case. */
export function worstCaseRowsOf(
  worst: WorstCase,
  limits: WorstCaseLimits,
): readonly WorstCaseRow[] {
  const executions = executionShares(worst);
  return [
    {
      measure: WorstCaseMeasure.Executions,
      total: worst.executions,
      madeUp: sharesText(executions),
    },
    {
      measure: WorstCaseMeasure.ConcurrentExecutions,
      total: worst.concurrentExecutions,
      madeUp: `${sharesText(concurrentShares(worst))}${atWorkText(worst, limits)}`,
    },
    { measure: WorstCaseMeasure.Steps, total: worst.treeSteps, madeUp: stepsText(executions) },
    ...boundRows(limits.bounds),
    {
      measure: WorstCaseMeasure.Depth,
      total: worst.depth + 1,
      madeUp: depthText(worst, limits.maxDepth),
    },
  ];
}

const MEASURE_WIDTH = Math.max(...Object.values(WorstCaseMeasure).map((measure) => measure.length));

/** The report of one start: its title, then one aligned row per number. */
export function worstCaseReportLines(worst: WorstCase, limits: WorstCaseLimits): readonly string[] {
  const rows = worstCaseRowsOf(worst, limits);
  const width = Math.max(...rows.map((row) => String(row.total).length));
  const { bounds } = limits;
  const pauses = bounds === undefined || bounds.pauses.length === 0 ? [] : bounds.pauses;
  return [
    `Worst case of one ${worst.start} call`,
    ...rows.map(
      (row) =>
        `  ${row.measure.padEnd(MEASURE_WIDTH)}  ${String(row.total).padEnd(width)}  ${row.madeUp}`,
    ),
    ...pauses.map((pause) => `  pause, not in the seconds: ${pause}`),
  ];
}

/** What the seconds and tokens of a report leave out, once under its starts: a figure is never read as more than it is. */
export const notCountedLine = (): string =>
  `not counted in the seconds and output tokens: ${NOT_COUNTED.join("; ")}`;
