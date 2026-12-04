import { usdText } from "../html/format.js";
import {
  BranchState,
  NodeState,
  type BranchCoverage,
  type EvalCoverageReport,
  type NodeCoverage,
} from "./model.js";

/** How the coverage report is told in words (#867): the table a person reads and the lines of the HTML. */

/** What each state says in a column of a table. */
export const STATE_TEXT: Readonly<Record<NodeState, string>> = {
  [NodeState.Verified]: "verified",
  [NodeState.Unasserted]: "live, nothing asserted",
  [NodeState.ReplayOnly]: "replay only",
  [NodeState.NotRun]: "declared, not run",
  [NodeState.Undeclared]: "undeclared",
};

/** A time in milliseconds; `—` where nothing measured it. */
export const ms = (value: number | null): string => (value === null ? "—" : `${String(value)} ms`);

/** A share as a percentage; `—` where it has no denominator. */
export const rateText = (value: number | null): string =>
  value === null ? "—" : `${(value * 100).toFixed(1)}%`;

/** A note as a line (a note is never a model's or a stored text). */
export const noteOf = (note: string): string => note;

/** One branch as a line. */
export const branchLineOf = (one: BranchCoverage): string =>
  `${one.router} → ${one.target}${one.reasons.length === 0 ? "" : ` — ${one.reasons.join("; ")}`}`;

function nodeLine(one: NodeCoverage): string {
  const declared = `${String(one.declared.approved)}/${String(one.declared.draft)}/${String(one.declared.stale)}/${String(one.declared.retired)}`;
  return [
    one.isBlind ? "blind   " : "covered ",
    `${one.node}  [${STATE_TEXT[one.state]}]`,
    `declared ${declared} (approved/draft/stale/retired)`,
    `live ${String(one.live.visits)}`,
    `asserted ${String(one.assertions.cases)} cases`,
    `replayed ${String(one.replayed.visits)}`,
    `runs ${String(one.runs.executed)}/${String(one.runs.planned)}${one.runs.skipped === 0 ? "" : ` (${String(one.runs.skipped)} skipped)`}`,
    usdText(one.health.usd),
    `p95 ${ms(one.health.latencyP95Ms)}`,
  ].join(" · ");
}

/** The lines `eval coverage` prints: the nodes, the branches that are unresolved, the notes, the summary. */
export function coverageLinesOf(report: EvalCoverageReport): readonly string[] {
  const { summary } = report;
  return [
    ...report.nodes.map(nodeLine),
    ...report.branches
      .filter((one) => one.state === BranchState.Unresolved)
      .map((one) => `unresolved branch  ${branchLineOf(one)}`),
    ...report.notes.map((one) => `note: ${one}`),
    `${String(summary.verified)} of ${String(summary.nodes)} nodes verified · ${String(summary.blind)} blind (${String(summary.unasserted)} live without an assertion, ${String(summary.replayOnly)} replay only, ${String(summary.notRun)} not run, ${String(summary.undeclared)} undeclared) · ${String(summary.unresolvedBranches)} of ${String(summary.branches)} branches unresolved`,
  ];
}
