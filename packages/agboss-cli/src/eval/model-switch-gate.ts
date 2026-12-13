import { z } from "zod";
import type { EvalRunReport } from "@agboss/core/eval";
import { CliError } from "../cli/errors.js";
import type { GatesPolicy } from "../cli/gates-policy.js";
import type { MatrixReport } from "./matrix-report.js";
import { SHADOW_REPORT_KIND, SHADOW_REPORT_SCHEMA_VERSION } from "./shadow-report.js";

/**
 * The verdicts of the `model-switch` gate (#726): over the matrix of the base and the candidate profile (#1476) — a case
 * that regressed, a cohort past its tolerance, a Pareto budget, the cost of the candidate's executions past
 * `maxCostIncreasePct` — and over the candidate's `agboss.shadow-replay` report (#1477) — the share of replays that failed
 * anew, left the frozen world or changed route, and each judge's pass rate between the kept outputs and the candidate's.
 * A report that is missing, unreadable, of another profile, cut short by its cap or committed to the repository is no
 * evidence: the gate fails closed (exit 7), never passes for want of it.
 */

export type ShadowLines = NonNullable<
  NonNullable<NonNullable<GatesPolicy["gates"]>["model-switch"]>["shadow"]
>;

const count = z.number().int().min(0);
const rate = z.number().min(0).max(1).nullable();

/** The part of an `agboss.shadow-replay` report the gate reads; anything else in it is left alone. */
const shadowReportSchema = z.object({
  kind: z.literal(SHADOW_REPORT_KIND),
  schemaVersion: z.literal(SHADOW_REPORT_SCHEMA_VERSION),
  profile: z.string().nullable(),
  replayed: count,
  notReplayed: count,
  divergence: z.object({
    "new-error": count,
    "diverged-boundary": count,
    "route-changed": count,
  }),
  judges: z
    .array(
      z
        .object({
          judge: z.string(),
          judged: count,
          keptPassRate: rate,
          candidatePassRate: rate,
        })
        // a judge measured on both sides has both rates; one with no verdict on a side has none
        .refine(
          (one) =>
            (one.judged === 0) === (one.keptPassRate === null || one.candidatePassRate === null),
        ),
    )
    .optional(),
});

export type GateShadowReport = z.infer<typeof shadowReportSchema>;

export const shadowInvalid = (message: string): CliError =>
  new CliError("gate", "gate.shadow-report-invalid", message);

/** The report as the gate reads it, or the refusal that says why it is no evidence for this candidate. */
export function shadowReportOfText(
  text: string,
  file: string,
  candidate: string,
  lines: ShadowLines,
): GateShadowReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw shadowInvalid(`${file} is not JSON`);
  }
  const checked = shadowReportSchema.safeParse(parsed);
  if (!checked.success)
    throw shadowInvalid(
      `${file} is not an ${SHADOW_REPORT_KIND} report of version ${String(SHADOW_REPORT_SCHEMA_VERSION)}`,
    );
  refuseUnfit(checked.data, file, candidate, lines);
  return checked.data;
}

/** A report of another profile, cut short, too small or with no judge measured is no evidence of this candidate. */
function refuseUnfit(
  report: GateShadowReport,
  file: string,
  candidate: string,
  lines: ShadowLines,
): void {
  if (report.profile !== candidate)
    throw shadowInvalid(
      `${file} replayed the profile ${report.profile ?? "(none: the application as written)"}, not the candidate ${candidate}`,
    );
  if (report.notReplayed > 0)
    throw shadowInvalid(
      `${file} is cut short: its cap kept ${String(report.notReplayed)} selected executions from replaying`,
    );
  const least = lines.minReplayed ?? 1;
  if (report.replayed < least)
    throw shadowInvalid(
      `${file} replayed ${String(report.replayed)} executions, fewer than the ${String(least)} the gate reads from`,
    );
  if (
    lines.maxJudgePassRateDrop !== undefined &&
    report.judges?.some((one) => one.judged > 0) !== true
  )
    throw shadowInvalid(
      `${file} measured no judge on both sides: maxJudgePassRateDrop needs a report of agboss eval shadow-replay --judges over executions its suites' judges judge`,
    );
}

/** `0.0500`. */
const shareText = (share: number): string => share.toFixed(4);

/** What the shadow report breaches, one line each; none when every limit holds. */
export function shadowBreachesOf(report: GateShadowReport, lines: ShadowLines): readonly string[] {
  const breaches: string[] = [];
  const limits: readonly [keyof GateShadowReport["divergence"], number | undefined, string][] = [
    ["new-error", lines.maxNewErrorRate, "maxNewErrorRate"],
    ["diverged-boundary", lines.maxDivergedBoundaryRate, "maxDivergedBoundaryRate"],
    ["route-changed", lines.maxRouteChangedRate, "maxRouteChangedRate"],
  ];
  for (const [kind, limit, line] of limits) {
    const share = report.divergence[kind] / report.replayed;
    if (share > (limit ?? Infinity))
      breaches.push(`shadow ${kind} rate ${shareText(share)} > ${line} ${String(limit)}`);
  }
  return [...breaches, ...judgeBreachesOf(report, lines.maxJudgePassRateDrop)];
}

/** Each judge whose pass rate fell more than `drop` from the kept outputs to the candidate's; a judge never measured is skipped. */
function judgeBreachesOf(report: GateShadowReport, drop: number | undefined): readonly string[] {
  const limit = drop ?? Infinity;
  return (
    report.judges?.flatMap((judge) => {
      if (judge.judged === 0) return [];
      // the schema holds both rates of a judge measured on both sides
      const kept = judge.keptPassRate ?? 0;
      const now = judge.candidatePassRate ?? 0;
      const fell = kept - now;
      return fell > limit
        ? [
            `shadow judge ${judge.judge} pass rate ${shareText(kept)} → ${shareText(now)} (−${shareText(fell)}) > maxJudgePassRateDrop ${String(drop)}`,
          ]
        : [];
    }) ?? []
  );
}

const sum = (values: readonly number[]): number => values.reduce((total, one) => total + one, 0);

/** What a profile's executions cost (the judges left out: they score both profiles alike). */
export const executionUsdOf = (reports: readonly EvalRunReport[]): number =>
  sum(reports.map((one) => one.spend.executionUsd));

/** The candidate's cost over the base's, in percent; a base that cost nothing makes any cost an infinite increase. */
export function costIncreasePctOf(baseUsd: number, candidateUsd: number): number {
  if (baseUsd === 0) return candidateUsd > 0 ? Infinity : 0;
  return ((candidateUsd - baseUsd) / baseUsd) * 100;
}

/** What the matrix of the base and the candidate breaches, one line each. */
export function matrixBreachesOf(
  report: MatrixReport,
  cost: { readonly baseUsd: number; readonly candidateUsd: number },
  maxCostIncreasePct: number | undefined,
): readonly string[] {
  const breaches: string[] = [];
  for (const { suite, comparison } of report.comparisons) {
    if (comparison.regressed.length > 0)
      breaches.push(
        `${suite}: ${String(comparison.regressed.length)} case(s) regressed — ${comparison.regressed.slice(0, 5).join(", ")}`,
      );
    for (const breach of comparison.pareto ?? [])
      breaches.push(`${suite}: the ${breach.metric} budget moved past its pareto limit`);
  }
  for (const slice of report.slices)
    if (slice.isRegressed)
      breaches.push(
        `cohort ${slice.cohort}: pass rate ${shareText(slice.baseRate)} → ${shareText(slice.candidateRate)} past its tolerance`,
      );
  const increase = costIncreasePctOf(cost.baseUsd, cost.candidateUsd);
  if (increase > (maxCostIncreasePct ?? Infinity))
    breaches.push(
      `the candidate's executions cost $${cost.candidateUsd.toFixed(4)} against $${cost.baseUsd.toFixed(4)} (+${Number.isFinite(increase) ? increase.toFixed(1) : "∞"}%) > maxCostIncreasePct ${String(maxCostIncreasePct)}`,
    );
  return breaches;
}

/** Exit 5: the candidate regressed. */
export const modelSwitchRegressed = (breaches: readonly string[]): CliError =>
  new CliError("quality", "eval.model-switch-regressed", breaches.join("; "));
