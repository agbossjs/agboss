import type { ErrorRecord } from "../core/error-record.js";
import type { CostReport } from "../finops/usage.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import type { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";

/** What the recorder reads of an ended run, and how long its rollups live (#1664). */

/** What a rollup reads of a visit: no hash, no text a model wrote but a judge's reason, which goes no further. */
export type ReflectedStep = Pick<
  ExecutionStepRecord,
  "step" | "error" | "judgeVerdicts" | "guardrailDecisions" | "spend" | "startedAt" | "endedAt"
>;

/** The facts of one run that ended (or rests at a pause), as the history record and the instance tell them. */
export interface EndedRunFacts {
  readonly tenantId: string;
  readonly executionId: string;
  readonly threadId: string;
  readonly ownerId?: string | undefined;
  /** The owner could not be read: the run is counted and leaves no sample, as an erasure by owner would not find it. */
  readonly isOwnerUnknown?: boolean | undefined;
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
  /** The time it ran, its human waits left out (`ExecutionTreeSummary.activeDurationMs`); `undefined` when it is not known. */
  readonly durationMs: number | undefined;
  /** `claimedAt - queuedAt`; absent when it is not known, and then in no histogram. */
  readonly queueWaitMs?: number | undefined;
  readonly steps: readonly ReflectedStep[];
  readonly path: readonly string[];
  readonly spend: CostReport;
  /** What ended it; absent when it finished. */
  readonly error?: ErrorRecord | undefined;
}

/** The facts read after the run's caller was answered. */
export type LateRunFacts = Partial<
  Pick<EndedRunFacts, "ownerId" | "isOwnerUnknown" | "durationMs">
>;

/** The settings of the rollups, resolved: milliseconds and a ring size. */
export interface ReflectionSettings {
  /** `1h` or `1d`. */
  readonly bucketWidthMs: number;
  readonly rollupTtlMs: number;
  readonly anomalyTtlMs: number;
  /** `0..200`; `0` keeps no sample. */
  readonly anomalyReservoirPerBucket: number;
}
