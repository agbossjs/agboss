/**
 * The values of the reflection rollup store (#1664): what an hourly bucket counts, what an anomaly
 * sample keeps, and what the framework hands the store to add and to read. Counters and names only:
 * no free text, no PII (the one text a sample holds, its masked preview, arrives sealed).
 */

/**
 * A fixed latency histogram: one count for each of the sixteen `LATENCY_BOUNDS_MS` (50 ms to 24 h, an upper bound inclusive) and one
 * for everything above the last, seventeen in all; a write with any other number of them is refused.
 */
export type LatencyBuckets = readonly number[];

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
 * What the judges of `ReflectionService.scoreSample` cost on the runs of a bucket (#1664): never part of what the runs spent
 * themselves (`totalSpendMicros`), and what is only estimated never part of what a provider said.
 */
export interface JudgeSpendMetrics {
  /** How often a judge was asked for a verdict and its cost was told, whether it gave one or not. */
  readonly judgeCalls: number;
  readonly judgeSpendMicros: number;
  readonly judgeTokens: number;
  /** How often one was asked and nobody can know what that cost: the call failed without saying it, or its instance died. */
  readonly estimatedJudgeCalls: number;
  /** A guess by the calls whose cost was told, no invoice; `0` when there was none to go by. */
  readonly estimatedJudgeSpendMicros: number;
  readonly estimatedJudgeTokens: number;
}

/**
 * The counters of a bucket: whole numbers from 0 that only grow, every one adding (a sum stops at `Number.MAX_SAFE_INTEGER`), so
 * a window of buckets is the sum of its buckets whichever of them expired.
 */
export interface ReflectionBucketMetrics extends JudgeSpendMetrics {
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
  /** The verdicts "passed" of the judges, one per judge: a run that two judges passed counts twice. */
  readonly judgePassedRuns: number;
  /** The verdicts "failed" of the judges, one per judge. */
  readonly judgeFailedRuns: number;
  readonly judgeHumanDisagreements: number;
  readonly totalInputTokens: number;
  readonly totalCachedInputTokens: number;
  readonly totalOutputTokens: number;
  /** What the runs spent themselves. */
  readonly totalSpendMicros: number;
  /** Pure execution time (`endedAt - claimedAt`), without the queue wait. */
  readonly durationBuckets: LatencyBuckets;
  /** The queue and cold-start wait (`claimedAt - queuedAt`). */
  readonly queueWaitBuckets: LatencyBuckets;
  /**
   * The pauses that opened in the bucket's hour, whichever run of its key asked. With `pausesClosed` two counters that only grow:
   * over a window that holds both, their difference is the pauses that wait.
   */
  readonly pausesOpened: number;
  /** The pauses that closed in the bucket's hour: answered, expired, handed to another, or left waiting when their run ended. */
  readonly pausesClosed: number;
  /**
   * The runs with a pause found open for longer than its reminder, or without one than the policy's threshold, each run counted once
   * in the hour that pause was asked: a count that only grows, not the runs that wait now.
   */
  readonly stalledPauseRuns: number;
  /**
   * The runs `stalledPauseRuns` is a part of: a run counts in each hour it asked a pause in, once however many, and one that never
   * asked any in the hour it ended.
   */
  readonly pauseCohortRuns: number;
  /** By node name: a bucket's first 200 names, every later one added under `other`. */
  readonly nodes: Readonly<Record<string, NodeRollupMetrics>>;
  /** By error code: a bucket's first 200 codes, every later one added under `other`. */
  /** Of an experiment's shadows, `not-compared:<reason>` too: the ones that say nothing of their variant and are in no other counter (#1665). */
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

/** What a pause of a run is counted for: that it opened, that its run asked one in an hour, that its run was found to wait for too long, and that it closed. */
export type ReflectionPausePhase =
  "pause-opened" | "pause-cohort" | "pause-stalled" | "pause-closed";

/**
 * What a run is counted for: that it rested held at a pause, that it ended, and what became of each of its pauses — the phase and
 * the pause's name — or that of the hour, or of the run itself, for what counts once in them — after a colon: 1 to 64 letters,
 * digits, `_` or `-`, so a phase is at most 78 characters and is kept whole.
 */
export type ReflectionRunPhase = "held" | "ended" | `${ReflectionPausePhase}:${string}`;

/** What a run, or a pause of it, adds to its bucket (and its anomaly sample's ring size), counted once per run and phase. */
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
 * Which slices a read sees, the store filtering: `primary` — the ordinary traffic of real users: the runs outside every experiment
 * and those of an experiment's control (`variantId: "control"`); `include-canaries` — the runs of the experiments' variants too;
 * `shadow-only` — the shadow dry runs, which neither of the others sees.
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
  /** An equality filter on top of `scope` (under `primary` an experiment's id selects its control). */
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
