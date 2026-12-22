import { featuresUnknownOf, type AffectedReason, type SuiteStanding } from "./affected.js";
import type { BaselineSource } from "./affected-baseline.js";

/** What `--affected` decided of one suite. */
export interface SuiteSelection {
  readonly suite: string;
  readonly isAffected: boolean;
  readonly reasons: readonly AffectedReason[];
  readonly baseline: BaselineSource;
  /** Its baseline predates feature versions (#1703): the staleness of its decision features is unknown, never a reason. */
  readonly isFeaturesUnknown?: true;
}

/** The decision of one suite: affected when the run is whole or a reason is given; its feature staleness told when unknown. */
export function suiteSelectionOf(
  suite: string,
  how: {
    readonly isWhole: boolean;
    readonly reasons: readonly AffectedReason[];
    readonly baseline: BaselineSource;
    readonly now: SuiteStanding | undefined;
  },
): SuiteSelection {
  const { isWhole, reasons, baseline, now } = how;
  const isUnknown = now !== undefined && featuresUnknownOf(now, baseline.standing);
  return {
    suite,
    isAffected: isWhole || reasons.length > 0,
    reasons,
    baseline,
    ...(isUnknown ? { isFeaturesUnknown: true as const } : {}),
  };
}
