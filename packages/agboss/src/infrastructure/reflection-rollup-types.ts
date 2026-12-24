/**
 * The values of the reflection rollup store (#1664): what an hourly bucket counts, what an anomaly
 * sample keeps, and what the framework hands the store to add and to read. Counters and names only:
 * no free text, no PII (the one text a sample holds, its masked preview, arrives sealed).
 */

/** A fixed latency histogram: counts of `[<=50, <=200, <=500, <=1000, <=2500, <=5000, <=15000, <=60000, >60000]` ms. */
export type LatencyBuckets = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

/** The six structural reasons a run's trajectory is kept in the anomaly reservoir. */
export type AnomalyBucketKind =
  | "judge-human-disagreement"
  | "negative-feedback"
  | "tool-approval-intervention"
  | "tool-spin"
  | "cycle-saturation"
  | "incident-or-abandoned-pause";

/** What one node of a workflow counted in a bucket. */
export interface NodeRollupMetrics {
  readonly visits: number;
  readonly errors: number;
  readonly judgeRetries: number;
  readonly judgeFailures: number;
  readonly maxVisitsHits: number;
  readonly toolSpins: number;
  readonly guardrailBlocks: number;
  readonly pauseOpened: number;
  readonly pauseExpiredOrAbandoned: number;
  readonly toolApprovalsDeclinedOrEdited: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly spendMicros: number;
  readonly latencyBuckets: LatencyBuckets;
}

/**
 * The key of a bucket: its hour (or day) and the build, profile, experiment slice and shadow flag
 * its runs belong to. `experimentId` and `variantId` are `""` outside an online experiment (#1665);
 * all of it is in the primary key, so a canary's runs never merge into the control's.
 */
export interface ReflectionBucketKey {
  readonly tenantId: string;
  readonly bucketStartMs: number;
  /**
   * The width of the bucket (`1h` or `1d`), part of the key: an application that changes its window starts rows of
   * the new width beside the old ones, which two rows of one midnight share no more than their start. Reads give
   * rows as stored, never re-bucketed.
   */
  readonly bucketWidthMs: number;
  readonly workflow: string;
  readonly buildId: string;
  readonly profile: string;
  readonly experimentId: string;
  readonly variantId: string;
  readonly isShadowDryRun: boolean;
}

/**
 * The counters of a bucket: whole numbers from 0 that only grow, every one adding (a sum stops at `Number.MAX_SAFE_INTEGER`), so
 * a window of buckets is the sum of its buckets whichever of them expired.
 */
export interface ReflectionBucketMetrics {
  readonly totalRuns: number;
  readonly succeededRuns: number;
  readonly failedRuns: number;
  readonly cancelledRuns: number;
  readonly heldRuns: number;
  readonly toolSpinRuns: number;
  readonly cycleSaturatedRuns: number;
  readonly guardrailBlockedRuns: number;
  readonly feedbackPositive: number;
  readonly feedbackNegative: number;
  readonly judgePassedRuns: number;
  readonly judgeFailedRuns: number;
  readonly judgeHumanDisagreements: number;
  readonly totalInputTokens: number;
  readonly totalCachedInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalSpendMicros: number;
  /** Pure execution time (`endedAt - claimedAt`), without the queue wait. */
  readonly durationBuckets: LatencyBuckets;
  /** The queue and cold-start wait (`claimedAt - queuedAt`). */
  readonly queueWaitBuckets: LatencyBuckets;
  /**
   * The pauses the runs that ended in the bucket had opened: with `pausesClosed` two counters that only grow, never the number open
   * now — the pause store knows that one, and `heldRuns` counts the runs that rested.
   */
  readonly pausesOpened: number;
  /** The pauses of those runs that closed: answered, expired, or left waiting when the run ended. */
  readonly pausesClosed: number;
  /** Runs found to have had a pause open longer than the limit, each counted once: a count that only grows, not the runs stalled now. */
  readonly stalledPauseRuns: number;
  /** By node name: a bucket's first 200 names, every later one added under `other`. */
  readonly nodes: Readonly<Record<string, NodeRollupMetrics>>;
  /** By error code: a bucket's first 200 codes, every later one added under `other`. */
  readonly errorCodeCounts: Readonly<Record<string, number>>;
}

/** An hourly bucket as the store keeps it. */
export interface ReflectionRollupBucket extends ReflectionBucketKey, ReflectionBucketMetrics {
  /** The latest expiry any delta gave it. */
  readonly expiresAt: Date;
}

/** What any write adds to a bucket: counters, for the tree they are of. */
export interface ReflectionBucketDelta extends ReflectionBucketKey {
  /** The root execution the delta is of: the store refuses it, with its sample, once that tree was erased. */
  readonly rootExecutionId: string;
  readonly metrics: ReflectionBucketMetrics;
  readonly expiresAt: Date;
  /** The ring size of the sample that goes with it (`0..200`); `0` keeps no sample. */
  readonly anomalyReservoirPerBucket: number;
}

/** What a run is counted for: that it rested held at a pause, and that it ended. */
export type ReflectionRunPhase = "held" | "ended";

/** What a run adds to its bucket (and its anomaly sample's ring size), counted once per run and phase. */
export interface ReflectionRollupDelta extends ReflectionBucketDelta {
  readonly runPhase: ReflectionRunPhase;
  /**
   * Until when a repeat of `(tenantId, rootExecutionId, runPhase)` adds nothing: the expiry of the row that says the run was
   * counted. A repeat after it would count again, so it outlives every retry and takeover.
   */
  readonly countedUntil: Date;
}

/** What a feedback adds to its run's bucket; each call adds. */
export interface ReflectionFeedbackDelta extends ReflectionBucketKey {
  /** The root execution the feedback is on: refused, with its sample, once that tree was erased. */
  readonly rootExecutionId: string;
  readonly feedbackPositive: number;
  readonly feedbackNegative: number;
  readonly judgeHumanDisagreements: number;
  readonly expiresAt: Date;
  readonly anomalyReservoirPerBucket: number;
}

/** A run kept in the bounded reservoir: its structure, never its text. Its tenant, run, workflow and slice are its delta's. */
export interface ReflectionAnomalySample {
  readonly tenantId: string;
  readonly anomalyId: string;
  readonly executionId: string;
  readonly threadId: string;
  readonly ownerId?: string | undefined;
  readonly workflow: string;
  readonly buildId: string;
  readonly profile: string;
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
  /** The run was a shadow dry run (#1665): the primary scope leaves its sample out. Default `false`. */
  readonly isShadowDryRun?: boolean | undefined;
  readonly bucketKind: AnomalyBucketKind;
  readonly recordedAt: Date;
  readonly primaryNode?: string | undefined;
  readonly errorCode?: string | undefined;
  readonly spinPattern?: "identical-calls" | "ping-pong" | "consecutive-errors" | undefined;
  readonly spendMicros: number;
  readonly durationMs: number;
  readonly structuralSummaryJson: string;
  /** Sealed by the caller (AEAD, `piiSecret`); the store keeps it as given. */
  readonly maskedPreviewPayload: string | null;
  readonly expiresAt: Date;
}

/**
 * Which slices a read sees, the store filtering: `primary` — the baseline, outside every experiment and no shadow dry run;
 * `include-canaries` — the baseline and the live canary slices, still no shadow dry run; `shadow-only` — the shadow dry runs.
 */
export type ReflectionScope = "primary" | "include-canaries" | "shadow-only";

/** Which buckets to read. */
export interface ReflectionQueryFilter {
  /** `undefined`: every tenant. */
  readonly tenantId?: string | undefined;
  /** Buckets starting at or after it. */
  readonly sinceMs?: number | undefined;
  /** Buckets starting before it. */
  readonly untilMs?: number | undefined;
  readonly workflow?: string | undefined;
  readonly buildId?: string | undefined;
  /** An equality filter on top of `scope` (the `primary` scope holds only `""`). */
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
  readonly scope: ReflectionScope;
}

/** Which samples to read, newest first. */
export interface ReflectionAnomalyFilter {
  readonly tenantId: string;
  readonly workflow?: string | undefined;
  readonly bucketKind?: AnomalyBucketKind | undefined;
  /** An equality filter on top of `scope`, as a bucket's: one experiment's samples. */
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
  /** Samples recorded at or after it. */
  readonly sinceMs?: number | undefined;
  /** Default `"primary"`: a canary's or a shadow run's anomaly never enters the baseline's diagnosis unasked. */
  readonly scope?: ReflectionScope | undefined;
  /** A whole number from 1. */
  readonly limit: number;
}
