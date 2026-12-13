import type { ExecutionHistoryRecord } from "@agboss/core/stores";
import type { ChildExecutionRecord } from "@agboss/core";
import type { EvalRunReport, EvalTrajectory } from "@agboss/core/eval";
import {
  detectSpins,
  detectToolSpins,
  visitKeyOf,
  type SpinCall,
  type ToolSpinFinding,
} from "./spin-detector.js";

/**
 * Where the CLI looks for tool spins (#1525) and how it says what it found: a kept execution's
 * tool-call trajectory (`eval mine-traces`, `eval score-traces`) and a failed eval run's trace
 * (`eval run`). A finding names the execution it was found in — the root's or a child's — and is
 * structure only: no argument, no output, no text of production.
 */

/** A finding of a kept execution, with the execution (the root or a child of it) and its workflow. */
export interface ExecutionSpinFinding extends ToolSpinFinding {
  readonly executionId: string;
  readonly workflow: string;
}

/** A finding of a failed eval run: its suite, case and run, and the execution whose trace holds it. */
export interface EvalSpinFinding extends ToolSpinFinding {
  readonly suite: string;
  readonly case: string;
  readonly run: number;
  readonly executionId: string;
}

/** What a command's JSON result adds: whether anything spun, and every finding. */
export interface SpinPart<TFinding extends ToolSpinFinding> {
  readonly spinDetected: boolean;
  readonly findings: readonly TFinding[];
}

export const spinPartOf = <TFinding extends ToolSpinFinding>(
  findings: readonly TFinding[],
): SpinPart<TFinding> => ({ spinDetected: findings.length > 0, findings });

/** A child's findings and its own children's, each under the child's own execution. */
function childSpinsOf(child: ChildExecutionRecord): ExecutionSpinFinding[] {
  const own = detectToolSpins(child.toolCalls).map((found) => ({
    ...found,
    executionId: child.executionId,
    workflow: child.workflow.name,
  }));
  return [...own, ...child.children.flatMap(childSpinsOf)];
}

/** The spins of a kept execution: its own tool calls', then its children's, depth first. */
export function recordSpinsOf(record: ExecutionHistoryRecord): ExecutionSpinFinding[] {
  const own = detectToolSpins(record.toolCalls).map((found) => ({
    ...found,
    executionId: record.executionId,
    workflow: record.workflow.name,
  }));
  return [...own, ...record.children.flatMap(childSpinsOf)];
}

/** The tool calls of a trace's own steps, each visit's in call order. */
const traceCallsOf = (trace: EvalTrajectory): SpinCall[] =>
  trace.steps.flatMap((step) =>
    step.toolCalls.map((call) => ({
      visit: visitKeyOf(step.nodeId, step.visitNumber, step.itemIndex),
      agent: step.nodeId,
      tool: call.tool,
      status: call.status,
      input: call.input,
    })),
  );

/** The spins of a trace, each with the execution it was found in: its own steps', then its children's. */
function traceSpinsOf(
  trace: EvalTrajectory,
): (ToolSpinFinding & { readonly executionId: string })[] {
  const own = detectSpins(traceCallsOf(trace)).map((found) => ({
    ...found,
    executionId: trace.executionId,
  }));
  return [...own, ...trace.children.flatMap(traceSpinsOf)];
}

/** The spins of a run's failed runs, case by case: a passing run is not looked at, a run without a trace has none to show. */
export function reportSpinsOf(report: EvalRunReport): EvalSpinFinding[] {
  return report.cases.flatMap((found) =>
    found.runResults
      .filter((result) => !result.passed && result.trace !== undefined)
      .flatMap((result) =>
        (result.trace === undefined ? [] : traceSpinsOf(result.trace)).map((spin) => ({
          ...spin,
          suite: report.suite,
          case: found.name,
          run: result.run,
        })),
      ),
  );
}

/** What the pattern says in a line. */
const PATTERN_WORDS: Readonly<Record<ToolSpinFinding["pattern"], string>> = {
  "identical-calls": "with identical arguments",
  "ping-pong": "with identical arguments between other calls",
  "consecutive-errors": "failing every time in a row",
};

/** One line per finding: who called what how often, where, and the advice. */
export const spinLineOf = (found: ToolSpinFinding & { readonly executionId: string }): string =>
  `tool spin: ${found.agent} called ${found.tool} ${String(found.count)}x ${PATTERN_WORDS[found.pattern]} (${found.pattern}) in ${found.executionId} — declare executionLimits.loopPolicy on the @Agent`;

/** The lines of at most `limit` findings, then how many more there are. */
export function spinLinesOf(
  findings: readonly (ToolSpinFinding & { readonly executionId: string })[],
  limit: number,
): string[] {
  const lines = findings.slice(0, limit).map(spinLineOf);
  if (findings.length > limit)
    lines.push(`… ${String(findings.length - limit)} more tool spins: --json lists every one`);
  return lines;
}
