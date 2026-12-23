import type { ErrorRecord } from "../core/error-record.js";
import type { CostReport } from "../finops/usage.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import type { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";

/** What the recorder reads of an ended run, and how long its rollups live (#1664). */

/** The facts of one run that ended (or rests at a pause), as the history record and the instance tell them. */
export interface EndedRunFacts {
  readonly tenantId: string;
  readonly executionId: string;
  readonly threadId: string;
  readonly ownerId?: string | undefined;
  readonly workflow: string;
  readonly buildId: string;
  readonly profile: string;
  /** Outside an online experiment both are absent. */
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
  readonly isShadowDryRun: boolean;
  readonly status: ExecutionHistoryStatus;
  readonly startedAt: Date;
  readonly endedAt: Date;
  /** The time it ran, its human waits left out (`ExecutionTreeSummary.activeDurationMs`). */
  readonly durationMs: number;
  /** `claimedAt - queuedAt`; absent for a direct `execute()`. */
  readonly queueWaitMs?: number | undefined;
  readonly steps: readonly ExecutionStepRecord[];
  readonly path: readonly string[];
  readonly spend: CostReport;
  /** What ended it; absent when it finished. */
  readonly error?: ErrorRecord | undefined;
}

/** The settings of the rollups, resolved: milliseconds and a ring size. */
export interface ReflectionSettings {
  /** `1h` or `1d`. */
  readonly bucketWidthMs: number;
  readonly rollupTtlMs: number;
  readonly anomalyTtlMs: number;
  /** `0..200`; `0` keeps no sample. */
  readonly anomalyReservoirPerBucket: number;
}
