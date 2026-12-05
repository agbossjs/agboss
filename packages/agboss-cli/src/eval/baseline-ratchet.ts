import type { EvalCaseMetrics, EvalRatchetNoiseFloor } from "@agboss/core/eval";
import type {
  BaselineWaiver,
  CompactBaselineCase,
  CompactBaselineSection,
} from "./baseline-compact.js";

/**
 * The ratchet of a baseline (#864, #1453 decisions 40 and 59): what an unsigned `--save-baseline` may change.
 * A baseline that got better or stayed the same passes. A **discrete** metric — a case that held pass^k and
 * does not, a case that was stable and flaps, the share of runs that retried — may not get worse at all; a
 * **continuous** one — cost, tokens, latency, over the cases the saved baseline and the run share — may
 * take on the suite's `ratchetNoiseFloor` over the last signed **anchor**, and no more, however many saves
 * in a row: the anchor does not move with them. Anything worse than that needs a signed waiver naming the
 * metric as it was before (`preLooseningMetric`), active (`expiresAt` ahead) in the ledger.
 */

/** What a ratchet measures. */
export type RatchetMetric = "pass-rate" | "flaky" | "retry-rate" | "cost" | "tokens" | "latency";

/** One way the candidate is worse than the baseline allows. */
export interface RatchetFinding {
  readonly metric: RatchetMetric;
  readonly message: string;
}

/** A signed waiver in force, as the ledger holds it. */
export interface ActiveWaiver extends BaselineWaiver {
  /** The baseline metrics before the loosening it allowed, by metric (`cost`, `tokens`, `latency`, `retry-rate`, `pass-rate`). */
  readonly preLooseningMetric: Readonly<Record<string, number>>;
}

const EPSILON = 1e-9;

const hasCaseInBoth = (
  stored: readonly CompactBaselineCase[],
  candidate: readonly CompactBaselineCase[],
): readonly { readonly before: CompactBaselineCase; readonly now: CompactBaselineCase }[] => {
  const before = new Map(stored.map((one) => [one.caseId, one]));
  return candidate.flatMap((now) => {
    const was = before.get(now.caseId);
    // a changed case is another case: what it measured is not comparable
    return was?.caseHash === now.caseHash ? [{ before: was, now }] : [];
  });
};

/** The discrete worsenings: a stable case that fails, a stable case that flaps. */
function discreteFindings(
  pairs: readonly { readonly before: CompactBaselineCase; readonly now: CompactBaselineCase }[],
): readonly RatchetFinding[] {
  return pairs.flatMap(({ before, now }): RatchetFinding[] => {
    if (before.passHatK === true && now.passHatK !== true)
      return [
        {
          metric: "pass-rate",
          message: `${now.caseId} passed every run in the baseline and does not now`,
        },
      ];
    if (!before.flaky && now.flaky)
      return [
        { metric: "flaky", message: `${now.caseId} was stable in the baseline and flaps now` },
      ];
    return [];
  });
}

const weighted = (
  cases: readonly CompactBaselineCase[],
  of: (metrics: EvalCaseMetrics) => number,
  at: (one: CompactBaselineCase) => EvalCaseMetrics | undefined,
): number =>
  cases.reduce((sum, one) => {
    const metrics = at(one);
    return metrics === undefined ? sum : sum + of(metrics) * one.executed;
  }, 0);

const CONTINUOUS = [
  { metric: "cost", of: (m: EvalCaseMetrics) => m.usd, floor: "cost" },
  { metric: "tokens", of: (m: EvalCaseMetrics) => m.tokens, floor: "tokens" },
  { metric: "latency", of: (m: EvalCaseMetrics) => m.latencyMs ?? 0, floor: "latency" },
] as const;

/** The continuous worsenings: the candidate's total over the common cases past the anchor's, by its floor. */
function continuousFindings(
  stored: CompactBaselineSection,
  pairs: readonly { readonly before: CompactBaselineCase; readonly now: CompactBaselineCase }[],
  floor: Required<EvalRatchetNoiseFloor>,
): readonly RatchetFinding[] {
  const common = pairs.map((pair) => pair.now);
  // a case the anchor has no metrics for (added since) is anchored at what the baseline holds of it
  const beforeMetrics = new Map(pairs.map((pair) => [pair.now.caseId, pair.before.metrics]));
  const anchored = (one: CompactBaselineCase): EvalCaseMetrics | undefined =>
    stored.anchor[one.caseId] ?? beforeMetrics.get(one.caseId);
  return CONTINUOUS.flatMap(({ metric, of, floor: key }): RatchetFinding[] => {
    const anchor = weighted(common, of, anchored);
    const now = weighted(common, of, (one) => one.metrics);
    if (anchor <= 0) return [];
    const limit = anchor * (1 + floor[key]);
    return now > limit + EPSILON
      ? [
          {
            metric,
            message: `${metric} is ${now.toPrecision(4)} over the common cases, past the ${(floor[key] * 100).toFixed(0)}% noise floor over the anchor's ${anchor.toPrecision(4)}`,
          },
        ]
      : [];
  });
}

/** The retry rate: no noise floor, so none of it may be added. */
function retryFindings(
  pairs: readonly { readonly before: CompactBaselineCase; readonly now: CompactBaselineCase }[],
): readonly RatchetFinding[] {
  const rate = (pick: (pair: (typeof pairs)[number]) => CompactBaselineCase): number => {
    const cases = pairs.map(pick);
    const runs = cases.reduce((sum, one) => sum + one.executed, 0);
    return runs === 0
      ? 0
      : weighted(
          cases,
          (m) => m.retryRate,
          (one) => one.metrics,
        ) / runs;
  };
  const before = rate((pair) => pair.before);
  const now = rate((pair) => pair.now);
  return now > before + EPSILON
    ? [
        {
          metric: "retry-rate",
          message: `${(now * 100).toFixed(1)}% of the runs retried, ${(before * 100).toFixed(1)}% in the baseline`,
        },
      ]
    : [];
}

/** Whether a waiver covers a metric: it names the metric as it was, and is still in force. */
const covers = (waiver: ActiveWaiver, metric: RatchetMetric): boolean =>
  Number.isFinite(waiver.preLooseningMetric[metric]);

/** What the ratchet finds, and the waivers that cover the findings. */
export interface RatchetResult {
  /** What is worse than the baseline allows and no waiver covers. */
  readonly findings: readonly RatchetFinding[];
  /** The waivers that allowed the rest: they are recorded in the section that is saved. */
  readonly used: readonly ActiveWaiver[];
}

/**
 * Checks a candidate section against the baseline it would replace. A first save has nothing to
 * be worse than.
 */
export function ratchetOf(
  stored: CompactBaselineSection | undefined,
  candidate: CompactBaselineSection,
  options: {
    readonly floor: Required<EvalRatchetNoiseFloor>;
    readonly waivers: readonly ActiveWaiver[];
  },
): RatchetResult {
  if (stored === undefined) return { findings: [], used: [] };
  const pairs = hasCaseInBoth(stored.cases, candidate.cases);
  const worse = [
    ...discreteFindings(pairs),
    ...continuousFindings(stored, pairs, options.floor),
    ...retryFindings(pairs),
  ];
  const waivedBy = (metric: RatchetMetric): ActiveWaiver | undefined =>
    options.waivers.find((waiver) => covers(waiver, metric));
  const findings = worse.filter((one) => waivedBy(one.metric) === undefined);
  const used = [
    ...new Map(
      worse.flatMap((one) => {
        const waiver = waivedBy(one.metric);
        return waiver === undefined ? [] : [[waiver.recordId, waiver] as const];
      }),
    ).values(),
  ];
  return { findings, used };
}

/**
 * The anchor of a section after a save: unchanged while no signed waiver loosened it — a case added since
 * is anchored at what it measures now — and the candidate's own once a waiver did.
 */
export function anchorAfter(
  stored: CompactBaselineSection | undefined,
  candidate: CompactBaselineSection,
  used: readonly ActiveWaiver[],
): CompactBaselineSection["anchor"] {
  if (stored === undefined || used.length > 0) return candidate.anchor;
  return Object.fromEntries(
    candidate.cases.flatMap((one) => {
      const kept = stored.anchor[one.caseId] ?? candidate.anchor[one.caseId];
      return kept === undefined ? [] : [[one.caseId, kept]];
    }),
  );
}
