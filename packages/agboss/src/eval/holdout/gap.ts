/**
 * The gap and what leaves the holdout (#1468, decision 127): `gap = visiblePassRate - hiddenPassRate`, overall for the suite — no
 * split by tier, which would give away one more bit per query. Only the gap, the threshold and the verdict are ever reported: no
 * case name, input, expectation or per-case result, and not the hidden pass rate itself.
 */

/** A pass rate as the cases that passed over the cases that ran. */
export interface PassRate {
  readonly passed: number;
  readonly total: number;
}

/** Whether a figure is a count of cases a run can have. */
export const isPassRate = (rate: PassRate): boolean =>
  Number.isSafeInteger(rate.passed) &&
  Number.isSafeInteger(rate.total) &&
  rate.total > 0 &&
  rate.passed >= 0 &&
  rate.passed <= rate.total;

/** What the holdout of a suite says. */
export interface HoldoutReport {
  readonly suite: string;
  /** Visible pass rate minus hidden pass rate. */
  readonly gap: number;
  readonly holdoutMaxGap: number;
  readonly verdict: "pass" | "fail";
}

/** The width of a rounding error of a quotient: a gap this far over the threshold is over it. */
const EPSILON = 1e-9;

/** The gap between a visible and a hidden pass rate. */
export const gapOf = (visible: PassRate, hidden: PassRate): number =>
  visible.passed / visible.total - hidden.passed / hidden.total;

/** The report of a run: the verdict is `fail` when the gap is over the threshold (equal passes). */
export function holdoutReportOf(
  suite: string,
  visible: PassRate,
  hidden: PassRate,
  holdoutMaxGap: number,
): HoldoutReport {
  const gap = gapOf(visible, hidden);
  return { suite, gap, holdoutMaxGap, verdict: gap > holdoutMaxGap + EPSILON ? "fail" : "pass" };
}

/** The line a failing verdict prints (`[eval.holdout-gap]`, exit 5): the gap and the threshold, nothing of the cases. */
export const holdoutGapMessage = (report: HoldoutReport): string =>
  `[eval.holdout-gap] ${report.suite}: the visible set passes ${report.gap.toFixed(3)} more than the hidden one; holdoutMaxGap is ${report.holdoutMaxGap.toFixed(3)}`;
