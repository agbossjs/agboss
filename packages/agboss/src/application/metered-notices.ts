import type { ShadowDropReason } from "../experiments/shadow-run.js";
import type { InstanceMetrics } from "../metrics/instance-metrics.js";
import type { HoldPolicyActionRecord } from "./hold-policy-look.js";

/** What an instance counts of what it did on its own; each `undefined` without a meter provider. */
export interface MeteredNotices {
  /** Counts an execution left to a newer build for its snapshot's format (#1465). */
  readonly onNewerFormat: (() => void) | undefined;
  /** Counts what the hold policy did on its own (#1552). */
  readonly onHoldPolicyAction: ((record: HoldPolicyActionRecord) => void) | undefined;
  /** Counts a shadow execution given up for live traffic (#1665). */
  readonly onShadowDropped: ((reason: ShadowDropReason) => void) | undefined;
}

export const meteredNoticesOf = (metrics: InstanceMetrics | undefined): MeteredNotices =>
  metrics === undefined
    ? { onNewerFormat: undefined, onHoldPolicyAction: undefined, onShadowDropped: undefined }
    : {
        onNewerFormat: () => {
          metrics.counters.resumeSkippedNewerFormat.add(1);
        },
        onHoldPolicyAction: (record) => {
          metrics.counters.holdPolicyActions.add(1, { ...record });
        },
        onShadowDropped: (reason) => {
          metrics.counters.shadowDropped.add(1, { reason });
        },
      };
