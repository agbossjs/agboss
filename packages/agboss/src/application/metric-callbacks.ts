import type { QuotaSkip } from "../app/remote/queue-fairness-wiring.js";
import type { InstanceMetrics } from "../metrics/instance-metrics.js";
import type { HoldPolicyActionRecord } from "./hold-policy-actions.js";

/**
 * What the instance's code calls to count what it did on its own: a resume left to a newer build's snapshot format (#1465), a
 * claim a tenant's cap held back (#1616) and an action of the hold policy (#1552) — none without a meter provider.
 */
export function countedBy(metrics: InstanceMetrics | undefined): {
  readonly onNewerFormat: (() => void) | undefined;
  readonly onQuotaSkip: ((skip: QuotaSkip) => void) | undefined;
  readonly onHoldPolicyAction: ((record: HoldPolicyActionRecord) => void) | undefined;
} {
  if (metrics === undefined)
    return { onNewerFormat: undefined, onQuotaSkip: undefined, onHoldPolicyAction: undefined };
  return {
    onNewerFormat: () => {
      metrics.resumeSkippedNewerFormat.add(1);
    },
    onQuotaSkip: (skip) => {
      metrics.quotaSkips.add(1, { ...skip });
    },
    onHoldPolicyAction: (record) => {
      metrics.holdPolicyActions.add(1, { ...record });
    },
  };
}
