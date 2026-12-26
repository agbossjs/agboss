import type { ErrorRecord } from "../core/error-record.js";
import type { NotComparedReason } from "../experiments/shadow-run.js";
import type { CostReport } from "../finops/usage.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import type { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import type { ReflectionLiveJudge } from "./live-judges.js";
import type { PauseMoments } from "./pause-events.js";

/** What the recorder reads of an ended run, and how long its rollups live (#1664). */

/** What a rollup reads of a visit: no hash, no text a model wrote but a judge's reason, which goes no further. */
export type ReflectedStep = Pick<
  ExecutionStepRecord,
  "error" | "judgeVerdicts" | "guardrailDecisions" | "spend" | "startedAt" | "endedAt"
> & {
  readonly step: Pick<ExecutionStepRecord["step"], "nodeId" | "visitNumber">;
  /** How long it took is not known: it is in no histogram. */
  readonly isUntimed?: true | undefined;
};

/** One pause of an ended run's tree, as its node counts it: the root's node that asked, or the one that launched the child that asked. */
export interface RunPause {
  readonly nodeId: string;
  /** Whether it waited for somebody; `false`: its channel decided at once, or it was handed to a pause that is counted itself. */
  readonly isOpened: boolean;
  /** Whether nobody answered it: its deadline passed, or the run ended while it waited. */
  readonly isAbandoned: boolean;
  /** Whether a person declined the tool call it asked about, or edited it. */
  readonly isCorrected: boolean;
}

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
  /** The pauses its tree's store keeps, as events: one that was counted while the run went on adds nothing. */
  readonly pauseMoments?: readonly PauseMoments[] | undefined;
  /** The pauses of its whole tree, for its nodes; absent when they are not known (a feedback's kept record, a store that failed). */
  readonly pauses?: readonly RunPause[] | undefined;
  readonly path: readonly string[];
  readonly spend: CostReport;
  /** What ended it; absent when it finished. */
  readonly error?: ErrorRecord | undefined;
  /** Why a shadow (#1665) is no comparison with control: it is counted by that alone, and is none of the variant's runs. */
  readonly notCompared?: NotComparedReason | undefined;
  /** Optional bounded PII-masked input/output preview, sealed under `piiSecret` when configured (#1664 AC4). */
  readonly maskedPreviewPayload?: string | null | undefined;
}

/** The facts read after the run's caller was answered. */
export type LateRunFacts = Partial<
  Pick<
    EndedRunFacts,
    "ownerId" | "isOwnerUnknown" | "durationMs" | "pauses" | "pauseMoments" | "maskedPreviewPayload"
  >
>;

/** What of an experiment a run counts for (#1665): its arm; nothing for a run of none. */
export type VariantSlice = Pick<EndedRunFacts, "experimentId" | "variantId">;

/** Reads the slice of a run of this instance's store. */
export type VariantSliceRead = (
  run: Pick<EndedRunFacts, "tenantId" | "executionId">,
) => Promise<VariantSlice>;

/** The settings of the rollups, resolved: milliseconds and a ring size. */
export interface ReflectionSettings {
  /** `1h` or `1d`. */
  readonly bucketWidthMs: number;
  readonly rollupTtlMs: number;
  readonly anomalyTtlMs: number;
  /** `0..200`; `0` keeps no sample. */
  readonly anomalyReservoirPerBucket: number;
  /** How long a pause without a reminder may wait before it is counted as stalled. */
  readonly stalledPauseAfterMs: number;
  /** How long after its end a run is left to its own instance before another records it. */
  readonly repeatAfterMs: number;
  /** Effective history retention per workflow that keeps history (`previewRetentionOf`); a preview is stored only when it cannot outlive this. */
  readonly previewHistoryTtls?: ReadonlyMap<string, number> | undefined;
  /** Who may score kept runs, and how long a claim of one holds; absent: nobody. */
  readonly scoring?: ReflectionScoringSettings | undefined;
}

/** The live judges of the policy, resolved. */
export interface ReflectionScoringSettings {
  readonly judges: readonly ReflectionLiveJudge[];
  readonly leaseMs: number;
  /** Absent: a certificate does not age. */
  readonly maxCertificateAgeMs?: number | undefined;
}
