import { ShadowDivergenceKind, type ShadowReplay } from "@agboss/core/internal";
import type { ShadowReport, ShadowTotals } from "./shadow-report.js";

/** What a person reads of a shadow replay (#1477): the breakdown, the cost and latency side by side, each divergence by its structure. */

/** How many diverged replays are listed one by one; the report file keeps them all. */
const LISTED = 20;

const money = (value: number): string => `$${value.toFixed(4)}`;
const millis = (value: number | null): string =>
  value === null ? "-" : `${String(Math.round(value))} ms`;

/** Why one replay diverged: the boundary it left its world at, the pause target, or the codes — never a value. */
function whyOf(replay: ShadowReplay): string {
  if (replay.boundary !== undefined) return `${replay.boundary.boundary} ${replay.boundary.name}`;
  if (replay.pauseTarget !== undefined) return `pause ${replay.pauseTarget}`;
  if (replay.candidate.errorCode !== undefined) return `failed: ${replay.candidate.errorCode}`;
  if (replay.kept.errorCode !== undefined) return `production failed: ${replay.kept.errorCode}`;
  return `finish ${replay.kept.finish ?? "-"} → ${replay.candidate.finish ?? "-"}`;
}

const sideText = (totals: ShadowTotals): string =>
  `${money(totals.usd)}, ${String(totals.tokens)} tokens, p50 ${millis(totals.latencyP50Ms)}, p95 ${millis(totals.latencyP95Ms)}`;

function skippedLine(report: ShadowReport): string | undefined {
  const { compacted, running, unknownStart, interrupted } = report.skipped;
  const parts = [
    [compacted, "compacted"],
    [running, "running"],
    [unknownStart, "with a start the candidate does not have"],
    [interrupted, "stopped or cancelled by an operator"],
  ] as const;
  const named = parts
    .filter(([count]) => count > 0)
    .map(([count, what]) => `${String(count)} ${what}`);
  return named.length === 0 ? undefined : `skipped: ${named.join(", ")}`;
}

export function shadowLines(report: ShadowReport): string[] {
  const through =
    report.profile === null ? "the application as written" : `profile ${report.profile}`;
  const lines = [
    `replayed ${String(report.replayed)} of ${String(report.selected)} kept executions through ${through}`,
    Object.values(ShadowDivergenceKind)
      .map((kind) => `${kind} ${String(report.divergence[kind])}`)
      .join(" · "),
  ];
  const skipped = skippedLine(report);
  if (skipped !== undefined) lines.push(skipped);
  if (report.notReplayed > 0)
    lines.push(`${String(report.notReplayed)} not replayed: the cap was reached`);
  lines.push(`production: ${sideText(report.kept)}`, `candidate:  ${sideText(report.candidate)}`);
  const diverged = report.replays.filter((replay) => replay.kind !== ShadowDivergenceKind.Matched);
  for (const replay of diverged.slice(0, LISTED))
    lines.push(
      `  ${replay.kind} ${replay.executionId} (${replay.workflow}, ${replay.start}): ${whyOf(replay)}`,
    );
  if (diverged.length > LISTED)
    lines.push(
      `  … ${String(diverged.length - LISTED)} more: --report <file.json> keeps every replay`,
    );
  return lines;
}
