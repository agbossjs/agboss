import type { EvalReplayReport } from "../run/report-replay.js";
import type { EvalReplay } from "./session.js";

/** What a session decided for one suite, as the run artifact says it (#863): the counts, the saving and every reason. */
export function replayReportOf(replay: EvalReplay, suite: string): EvalReplayReport {
  const mine = replay.decisions.filter((one) => one.suite === suite);
  const count = (kind: "run" | "judge", outcome: "replayed" | "live"): number =>
    mine.filter((one) => one.kind === kind && one.outcome === outcome).length;
  return {
    ttlMs: replay.ttlMs,
    runs: { replayed: count("run", "replayed"), live: count("run", "live") },
    judges: { replayed: count("judge", "replayed"), live: count("judge", "live") },
    savedUsd: Number(mine.reduce((sum, one) => sum + (one.savedUsd ?? 0), 0).toFixed(6)),
    savedTokens: mine.reduce((sum, one) => sum + (one.savedTokens ?? 0), 0),
    decisions: mine.map((one) => ({
      kind: one.kind,
      case: one.caseName,
      run: one.run,
      ...(one.judge === undefined ? {} : { judge: one.judge }),
      outcome: one.outcome,
      ...(one.reason === undefined ? {} : { reason: one.reason }),
      ...(one.invalidations === undefined || one.invalidations.length === 0
        ? {}
        : { invalidations: one.invalidations.map((entry) => entry.message) }),
    })),
  };
}

/** The `replay` field of a run artifact: present only for a run that had a session. */
export const replayFieldOf = (
  replay: EvalReplay | undefined,
  suite: string,
): { readonly replay?: EvalReplayReport } =>
  replay === undefined ? {} : { replay: replayReportOf(replay, suite) };
