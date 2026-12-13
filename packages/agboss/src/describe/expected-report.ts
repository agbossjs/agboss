import { MIN_SAMPLES } from "../eval/percentile.js";
import { percentileText, type StartExpectationStats } from "./expected-bounds.js";

/**
 * The expected figures of a start as `agboss check --stats` and `agboss describe --stats` print them (#1550),
 * right under `Worst case of one <start> call`. The worst case stays what bounds a run; these are what ran.
 */

/** The worst-case rows a report holds, by the numbers an expected figure is compared with. */
export interface WorstCaseTotals {
  /** The worst case in seconds of compute; absent when the report has none. */
  readonly seconds?: number | undefined;
  /** The worst case in output tokens. */
  readonly outputTokens?: number | undefined;
}

type Label = "p50" | "p95" | "p99";
const LABELS: readonly Label[] = ["p50", "p95", "p99"];

const secondsText = (ms: number): string =>
  ms < 1000 ? `${String(Math.round(ms))} ms` : `${String(Math.round(ms / 10) / 100)} s`;
const tokensText = (value: number): string => String(Math.round(value));
const usdText = (value: number): string => `$${value.toFixed(4)}`;

/** `14%`, or `<1%` below one percent: a share is never shown as a false zero. */
const shareText = (ratio: number): string =>
  ratio * 100 < 1 ? "<1%" : `${String(Math.round(ratio * 100))}%`;

/** `p95 3.4 s (14% of worst case)`; the share only where the worst case is known and above 0. */
function figureText(
  label: Label,
  parts: {
    readonly value: number | null;
    readonly n: number;
    readonly format: (value: number) => string;
    readonly worst?: number | undefined;
    /** How many of this figure's unit make one of the worst case's (1000 ms to a second). */
    readonly per?: number;
  },
): string {
  if (parts.value === null)
    return `${label} ${percentileText(null, { n: parts.n, need: MIN_SAMPLES[label], format: parts.format })}`;
  // no worst case (none, or zero) gives NaN here: no share
  const worst = Number(parts.worst);
  const share =
    label !== "p50" && worst > 0
      ? ` (${shareText(parts.value / (parts.per ?? 1) / worst)} of worst case)`
      : "";
  return `${label} ${parts.format(parts.value)}${share}`;
}

/**
 * The lines of an expected report for one start: where the samples are from and how many, then p50, p95
 * and p99 of the active time, the output tokens and the spend. A percentile the sample is too small for reads
 * `unknown (n=…, need ≥…)`; p95 and p99 are also a share of the worst case in time and tokens.
 */
export function expectedReportLines(
  stats: StartExpectationStats,
  worst: WorstCaseTotals,
  isCurrent = true,
): readonly string[] {
  const scope = stats.mixedBuilds ? "all builds" : isCurrent ? "current build" : "another build";
  const profile = stats.profile === undefined ? "" : `, profile ${stats.profile}`;
  const n = stats.sampleCount;
  const row = (
    name: string,
    pick: (label: Label) => number | null,
    format: (value: number) => string,
    against?: { readonly worst: number | undefined; readonly per?: number },
  ): readonly [string, string] => [
    name,
    LABELS.map((label) =>
      figureText(label, {
        value: pick(label),
        n,
        format,
        worst: against?.worst,
        per: against?.per,
      }),
    ).join(" · "),
  ];
  const rows = [
    row("active time", (l) => stats.activeDurationMs[l], secondsText, {
      worst: worst.seconds,
      per: 1000,
    }),
    row("output tokens", (l) => stats.outputTokens[l], tokensText, { worst: worst.outputTokens }),
    row("spend USD", (l) => stats.spendUsd[l], usdText),
  ];
  const width = Math.max(...rows.map(([name]) => name.length));
  return [
    `Expected (${stats.source}, n=${String(n)}, ${scope}${profile})`,
    ...rows.map(([name, text]) => `  ${name.padEnd(width)}  ${text}`),
    ...(stats.nonFinishedCount === 0
      ? []
      : [
          `  ${String(stats.nonFinishedCount)} did not finish (failed, stopped or cancelled): not in the percentiles`,
        ]),
  ];
}

/**
 * The stats of one start out of a file's: the one of the current snapshot when there is one, else the
 * one with the most samples, said not to be current (the `[stats.mixed-builds]` note).
 */
export function expectationOfStart(
  all: readonly StartExpectationStats[],
  start: { readonly workflow: string; readonly start: string },
  snapshotHash: string | undefined,
): { readonly stats: StartExpectationStats; readonly isCurrent: boolean } | undefined {
  const ofStart = all.filter((one) => one.workflow === start.workflow && one.start === start.start);
  const current = ofStart.find(
    (one) => !one.mixedBuilds && snapshotHash !== undefined && one.snapshotHash === snapshotHash,
  );
  if (current !== undefined) return { stats: current, isCurrent: true };
  const [most] = [...ofStart].sort((a, b) => b.sampleCount - a.sampleCount);
  // an eval's stats carry no snapshot: they are of the build under review by construction
  return most === undefined ? undefined : { stats: most, isCurrent: most.source === "eval" };
}
