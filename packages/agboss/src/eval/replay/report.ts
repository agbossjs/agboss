import type { EvalReplayDecisionReport, EvalReplayReport } from "../run/report-replay.js";
import type { EvalReplay, ReplayDecision } from "./session.js";

/** One decision as the artifact says it: its place, its outcome, why it ran live and what it saved. */
const decisionReportOf = (one: ReplayDecision): EvalReplayDecisionReport => ({
  kind: one.kind,
  case: one.caseName,
  run: one.run,
  ...(one.judge === undefined ? {} : { judge: one.judge }),
  ...placeOf(one),
  outcome: one.outcome,
  ...(one.reason === undefined ? {} : { reason: one.reason }),
  ...(one.invalidations === undefined || one.invalidations.length === 0
    ? {}
    : { invalidations: one.invalidations.map((entry) => entry.message) }),
  ...(one.savedLatencyMs === undefined ? {} : { savedLatencyMs: one.savedLatencyMs }),
  ...(one.savedRetries === undefined ? {} : { savedRetries: one.savedRetries }),
});

/** Where a workflow step ran: its node, visit, copy and item. */
const placeOf = (
  one: ReplayDecision,
): Pick<EvalReplayDecisionReport, "node" | "visit" | "copy" | "item"> => ({
  ...(one.node === undefined ? {} : { node: one.node }),
  ...(one.visit === undefined ? {} : { visit: one.visit }),
  ...(one.copy === undefined ? {} : { copy: one.copy }),
  ...(one.item === undefined ? {} : { item: one.item }),
});

/** What a session decided for one suite, as the run artifact says it (#863): the counts, the saving and every reason. */
export function replayReportOf(replay: EvalReplay, suite: string): EvalReplayReport {
  const mine = replay.decisions.filter((one) => one.suite === suite);
  const count = (kind: "run" | "step" | "judge", outcome: "replayed" | "live"): number =>
    mine.filter((one) => one.kind === kind && one.outcome === outcome).length;
  return {
    ttlMs: replay.ttlMs,
    runs: { replayed: count("run", "replayed"), live: count("run", "live") },
    steps: { replayed: count("step", "replayed"), live: count("step", "live") },
    judges: { replayed: count("judge", "replayed"), live: count("judge", "live") },
    savedUsd: Number(mine.reduce((sum, one) => sum + (one.savedUsd ?? 0), 0).toFixed(6)),
    savedTokens: mine.reduce((sum, one) => sum + (one.savedTokens ?? 0), 0),
    decisions: mine.map(decisionReportOf),
  };
}

/** The `replay` field of a run artifact: present only for a run that had a session. */
export const replayFieldOf = (
  replay: EvalReplay | undefined,
  suite: string,
): { readonly replay?: EvalReplayReport } =>
  replay === undefined ? {} : { replay: replayReportOf(replay, suite) };
