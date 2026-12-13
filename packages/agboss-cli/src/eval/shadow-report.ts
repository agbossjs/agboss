import {
  ShadowDivergenceKind,
  ShadowJudgeOutcome,
  type ShadowReplay,
  type ShadowReplayRun,
  type ShadowSkipped,
} from "@agboss/core/internal";
import type { EvalBudgetReport } from "@agboss/core/eval";
import { CliError } from "../cli/errors.js";
import { compareText } from "../analysis/closure-text.js";

/**
 * What `agboss eval shadow-replay` reports (#1477): the divergence breakdown, the shifts by the kept route
 * (`routeSignature`) and by workflow and start, the cost, tokens and latency of production against the candidate, and
 * every replay as structure — kinds, names, statuses, signatures, codes and numbers. No input, output, argument or text
 * of an execution goes in: the report can be handed around.
 */

export const SHADOW_REPORT_KIND = "agboss.shadow-replay";
export const SHADOW_REPORT_SCHEMA_VERSION = 1;

export type ShadowKindCounts = Readonly<Record<ShadowDivergenceKind, number>>;

/** The replays of one group (a kept route, a start) and how they diverged. */
export interface ShadowGroup {
  readonly workflow: string;
  readonly key: string;
  readonly replays: number;
  /** Replays that did not match. */
  readonly diverged: number;
  readonly kinds: ShadowKindCounts;
}

/** One side's totals and its latency percentiles. */
export interface ShadowTotals {
  readonly usd: number;
  readonly tokens: number;
  readonly latencyP50Ms: number | null;
  readonly latencyP95Ms: number | null;
}

/**
 * One judge over every replay of a start it judges (`--judges`, #726): its pass rate on what production kept and on
 * the candidate's output, over the replays where it gave a verdict on both sides — a negative `delta` is a candidate
 * that passes it less often.
 */
export interface ShadowJudgeRate {
  readonly judge: string;
  /** Replays where it gave a verdict on both sides. */
  readonly judged: number;
  readonly keptPassed: number;
  readonly candidatePassed: number;
  /** `null` when it judged none. */
  readonly keptPassRate: number | null;
  readonly candidatePassRate: number | null;
  /** The candidate's rate less production's; `null` when it judged none. */
  readonly delta: number | null;
  /** Replays where it gave no verdict on a side: one did not finish, it threw, or it does not judge the finish. */
  readonly noVerdict: number;
}

export interface ShadowReport {
  readonly kind: typeof SHADOW_REPORT_KIND;
  readonly schemaVersion: typeof SHADOW_REPORT_SCHEMA_VERSION;
  /** The candidate's profile; `null` for the application as written. */
  readonly profile: string | null;
  readonly selected: number;
  readonly replayed: number;
  /** Selected and kept from replaying by the cap. */
  readonly notReplayed: number;
  readonly skipped: ShadowSkipped;
  readonly divergence: ShadowKindCounts;
  readonly byRoute: readonly ShadowGroup[];
  readonly byStart: readonly ShadowGroup[];
  readonly kept: ShadowTotals;
  readonly candidate: ShadowTotals;
  readonly budget: EvalBudgetReport;
  /** Under `--judges` only: each judge's pass rates, by its name; empty when no suite judges a replayed start. */
  readonly judges?: readonly ShadowJudgeRate[];
  readonly replays: readonly ShadowReplay[];
}

const zeroKinds = (): Record<ShadowDivergenceKind, number> =>
  Object.fromEntries(Object.values(ShadowDivergenceKind).map((kind) => [kind, 0])) as Record<
    ShadowDivergenceKind,
    number
  >;

/** The nearest-rank percentile; `null` for no value. */
export function percentileOf(values: readonly number[], p: number): number | null {
  // the rank is from 1 to the count for 0 < p ≤ 1; no value has no rank (index -1)
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(p * sorted.length) - 1] ?? null;
}

function totalsOf(sides: readonly ShadowReplay["kept"][]): ShadowTotals {
  const latencies = sides.flatMap((side) => (side.latencyMs === undefined ? [] : [side.latencyMs]));
  return {
    usd: sides.reduce((sum, side) => sum + side.usd, 0),
    tokens: sides.reduce((sum, side) => sum + side.tokens, 0),
    latencyP50Ms: percentileOf(latencies, 0.5),
    latencyP95Ms: percentileOf(latencies, 0.95),
  };
}

/** The replays grouped by `keyOf`, each group's kinds counted; groups in the order of their first replay. */
function groupsOf(
  replays: readonly ShadowReplay[],
  keyOf: (replay: ShadowReplay) => string,
): ShadowGroup[] {
  const groups = new Map<
    string,
    { workflow: string; key: string; kinds: Record<ShadowDivergenceKind, number> }
  >();
  for (const replay of replays) {
    const key = keyOf(replay);
    const id = `${replay.workflow}\u0000${key}`;
    const group = groups.get(id) ?? { workflow: replay.workflow, key, kinds: zeroKinds() };
    group.kinds[replay.kind] += 1;
    groups.set(id, group);
  }
  return [...groups.values()].map((group) => {
    const replayed = Object.values(group.kinds).reduce((sum, count) => sum + count, 0);
    return {
      ...group,
      replays: replayed,
      diverged: replayed - group.kinds[ShadowDivergenceKind.Matched],
    };
  });
}

/** Each judge's pass rates over the replays it judged, sorted by its name. */
export function judgeRatesOf(replays: readonly ShadowReplay[]): readonly ShadowJudgeRate[] {
  const counts = new Map<
    string,
    { judged: number; keptPassed: number; candidatePassed: number; noVerdict: number }
  >();
  for (const verdict of replays.flatMap((replay) => replay.judges ?? [])) {
    const count = counts.get(verdict.judge) ?? {
      judged: 0,
      keptPassed: 0,
      candidatePassed: 0,
      noVerdict: 0,
    };
    counts.set(verdict.judge, count);
    if (
      verdict.kept === ShadowJudgeOutcome.NoVerdict ||
      verdict.candidate === ShadowJudgeOutcome.NoVerdict
    ) {
      count.noVerdict += 1;
      continue;
    }
    count.judged += 1;
    if (verdict.kept === ShadowJudgeOutcome.Passed) count.keptPassed += 1;
    if (verdict.candidate === ShadowJudgeOutcome.Passed) count.candidatePassed += 1;
  }
  return [...counts.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([judge, count]) => {
      if (count.judged === 0)
        return { judge, ...count, keptPassRate: null, candidatePassRate: null, delta: null };
      const keptPassRate = count.keptPassed / count.judged;
      const candidatePassRate = count.candidatePassed / count.judged;
      return {
        judge,
        ...count,
        keptPassRate,
        candidatePassRate,
        delta: candidatePassRate - keptPassRate,
      };
    });
}

export function shadowReportOf(
  run: ShadowReplayRun,
  budget: EvalBudgetReport,
  profile: string | undefined,
  judges = false,
): ShadowReport {
  const divergence = zeroKinds();
  for (const replay of run.replays) divergence[replay.kind] += 1;
  return {
    kind: SHADOW_REPORT_KIND,
    schemaVersion: SHADOW_REPORT_SCHEMA_VERSION,
    profile: profile ?? null,
    selected: run.selected,
    replayed: run.replays.length,
    notReplayed: run.notReplayed,
    skipped: run.skipped,
    divergence,
    byRoute: groupsOf(run.replays, (replay) => replay.kept.routeSignature ?? "-"),
    byStart: groupsOf(run.replays, (replay) => replay.start),
    kept: totalsOf(run.replays.map((replay) => replay.kept)),
    candidate: totalsOf(run.replays.map((replay) => replay.candidate)),
    budget,
    ...(judges ? { judges: judgeRatesOf(run.replays) } : {}),
    replays: run.replays,
  };
}

/** `eval.budget-exceeded` when the cap kept a selected record from replaying. */
export function shadowBudgetFailureOf(report: ShadowReport): CliError | undefined {
  if (report.notReplayed === 0) return undefined;
  const { budget } = report;
  return new CliError(
    "eval-blocked",
    "eval.budget-exceeded",
    `the ${budget.exceeded ?? "spend"} cap was reached after ${String(report.replayed)} replays ($${budget.spentUsd.toFixed(4)}, ${String(budget.spentTokens)} tokens): ${String(report.notReplayed)} selected executions were not replayed`,
  );
}
