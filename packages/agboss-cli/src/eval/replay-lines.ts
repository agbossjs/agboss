import type { EvalRunReport } from "@agboss/core/eval";

/** What a run did with the replay cache, as lines a person reads (#863): the counts, what the replays saved and why a value ran live. */
export function replayLinesOf(report: EvalRunReport): readonly string[] {
  const { replay } = report;
  if (replay === undefined) return [];
  const runs = replay.runs.replayed + replay.runs.live;
  const steps = replay.steps.replayed + replay.steps.live;
  const judges = replay.judges.replayed + replay.judges.live;
  const lines = [
    `replay: ${String(replay.runs.replayed)} of ${String(runs)} runs, ${String(replay.steps.replayed)} of ${String(steps)} steps and ${String(replay.judges.replayed)} of ${String(judges)} judge verdicts from the cache — $${replay.savedUsd.toFixed(4)} and ${String(replay.savedTokens)} tokens not spent`,
  ];
  for (const one of replay.decisions) {
    if (one.outcome !== "live" || one.reason === undefined || one.reason === "absent") continue;
    const place =
      one.node === undefined
        ? ""
        : ` (${one.node} visit ${String(one.visit)}${one.item === undefined ? "" : ` item ${String(one.item)}`})`;
    const subject = `${one.case}#${String(one.run)}${one.judge === undefined ? place : ` (${one.judge})`}`;
    lines.push(
      `  live ${subject}: ${one.invalidations === undefined ? one.reason : one.invalidations.join("; ")}`,
    );
  }
  return lines;
}
