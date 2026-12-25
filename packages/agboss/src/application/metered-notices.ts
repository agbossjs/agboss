import type { QuotaSkip } from "../app/remote/queue-fairness-wiring.js";
import type { ShadowDropReason } from "../experiments/shadow-run.js";
import type { InstanceMetrics } from "../metrics/instance-metrics.js";
import type { LookOutcome } from "./experiment-watch.js";
import type { HoldPolicyActionRecord } from "./hold-policy-look.js";

/** What an instance counts of what it did on its own; each `undefined` without a meter provider. */
export interface MeteredNotices {
  /** Counts an execution left to a newer build for its snapshot's format (#1465). */
  readonly onNewerFormat: (() => void) | undefined;
  /** Counts a pause whose answer is left to another build (#1614). */
  readonly onAnswerLeft: (() => void) | undefined;
  /** Counts what the hold policy did on its own (#1552). */
  readonly onHoldPolicyAction: ((record: HoldPolicyActionRecord) => void) | undefined;
  /** Counts a claim a tenant's cap skipped (#1616, `agboss.instance.queue.quota_skips`). */
  readonly onQuotaSkip: ((skip: QuotaSkip) => void) | undefined;
  /** Counts a shadow execution given up for live traffic (#1665). */
  readonly onShadowDropped: ((reason: ShadowDropReason) => void) | undefined;
  /** Counts a look of the experiments' monitor (#1665, `agboss.instance.experiments.looks`). */
  readonly onExperimentLook: ((outcome: LookOutcome) => void) | undefined;
}

export const meteredNoticesOf = (metrics: InstanceMetrics | undefined): MeteredNotices =>
  metrics === undefined
    ? {
        onNewerFormat: undefined,
        onAnswerLeft: undefined,
        onHoldPolicyAction: undefined,
        onQuotaSkip: undefined,
        onShadowDropped: undefined,
        onExperimentLook: undefined,
      }
    : {
        onNewerFormat: () => {
          metrics.counters.resumeSkippedNewerFormat.add(1);
        },
        onAnswerLeft: () => {
          metrics.counters.resumeSkippedAnswer.add(1);
        },
        onHoldPolicyAction: (record) => {
          metrics.counters.holdPolicyActions.add(1, { ...record });
        },
        onQuotaSkip: (skip) => {
          metrics.counters.quotaSkips.add(1, { ...skip });
        },
        onShadowDropped: (reason) => {
          metrics.counters.shadowDropped.add(1, { reason });
        },
        onExperimentLook: (outcome) => {
          metrics.counters.experimentLooks.add(1, { outcome });
        },
      };
