import type { Milliseconds } from "../units/index.js";

/**
 * Online experiments (#1665, ADR-0048): `1 control + 1..N canary variants`, their shares in basis points over a ring of
 * 1 000 slots, the guardrails that roll one variant back alone and the criteria that promote it.
 */

/** How an experiment splits traffic. */
export enum ExperimentMode {
  /** Shares of the callers go to `1..N` candidate profiles of one build. */
  ProfileSplit = "profile-split",
  /** Shares of the callers go to `1..N` concurrent builds, pinned on the root queue. */
  BuildSplit = "build-split",
  /** Every caller runs on control; a share is mirrored asynchronously into `dryRun` simulations. */
  ShadowMirror = "shadow-mirror",
}

/** Who decides a variant is promoted. */
export enum PromotionMode {
  ManualGate = "manual-gate",
  AutoProgressive = "auto-progressive",
}

export type VariantStatus =
  "active" | "ready-to-promote" | "promoted" | "aborted-by-guardrail" | "aborted-by-operator";

/** `promoted`: the winner serves every root until the experiment is closed; `completed`: it was closed. */
export type ExperimentStatus = "active" | "promoted" | "aborted" | "completed";

export type PromotionVerdictKind =
  | "collecting"
  | "promote"
  | "inconclusive"
  | "rollback"
  /** The variant has runs and control has none beside them: nothing to judge by, never promoted. */
  | "no-control-data";

/** What a subject's first assignment is kept by, so a conversation stays on its variant. */
export type StickyBy = "thread" | "owner" | "tenant" | "execution";

/** The weights are whole slots of the ring: `10 bps = 0.1 %`. */
export const SLOT_COUNT = 1_000;
export const BPS_PER_SLOT = 10;
export const FULL_BPS = SLOT_COUNT * BPS_PER_SLOT;
/** The most candidate variants one experiment has. */
export const MAX_VARIANTS = 8;
/** The ring's name for the slots no variant owns. */
export const CONTROL = "control";

export interface ExperimentVariantSpec {
  readonly variantId: string;
  readonly profile?: string | undefined;
  readonly buildId?: string | undefined;
  /** Traffic share (splits) or mirror rate (`ShadowMirror`) in basis points (`0..10_000`, step `10`). */
  readonly weightBps: number;
  /**
   * The weights the variant rises through, one at a time (`step`; `AutoProgressive` by itself, each after the observation window and
   * a verdict that says so). Rising, whole slots, and together with the other variants' last steps short of everything: control
   * keeps a share to be compared with, and all of the traffic is the promotion.
   */
  readonly stepsBps?: readonly number[] | undefined;
  readonly maxSpendUsd?: number | undefined;
}

export interface ExperimentGuardrails {
  readonly maxSpendUsdPerVariant?: number | undefined;
  /** The runs a rate needs, in hours control ran too (`maxFailedRunRate`: any runs); default `20`. */
  readonly guardrailMinRuns?: number | undefined;
  /** Default `0`: any incompatible or fault hold trips the rollback at once. */
  readonly maxHoldCount?: number | undefined;
  /** Default `0.05`: the certain part of the excess over control, not the observed one (so are the rates below). */
  readonly maxErrorRateDelta?: number | undefined;
  /** An excess this large is reported as a gross failure; default `0.25`. */
  readonly grossErrorRateDelta?: number | undefined;
  /** The share of failed runs a variant is stopped at whatever control does, or with no control data at all; default `0.50`. */
  readonly maxFailedRunRate?: number | undefined;
  /** Default `0.05`. */
  readonly maxSpinRateDelta?: number | undefined;
  /** Default `0.10`. */
  readonly maxGuardrailBlockDelta?: number | undefined;
  /**
   * Default `0.10`: of the runs that asked a pause in an hour, or ended in it with none asked, those with a pause of it that waited
   * longer than its reminder or the `stalledPauseAfter` of the application's `reflection` (#1664). An hour is judged once that has passed.
   */
  readonly maxStalledPauseDelta?: number | undefined;
  /** On the pure execution duration (a cold start's queue wait excluded); default `2.0`. */
  readonly maxP95ExecutionLatencyFactor?: number | undefined;
  /** `BuildSplit`: a variant whose build has no live worker past this is aborted; default 60 s. */
  readonly targetBuildOfflineGrace?: Milliseconds | undefined;
}

export interface ExperimentCriteria {
  /** Default `100`. */
  readonly minRunsPerVariant?: number | undefined;
  /** Default 24 h. */
  readonly minObservationWindow?: Milliseconds | undefined;
  /** How long after its end an hour at whose end pauses were open is not judged yet; the last quarter of an hour never is. Default 1 h. */
  readonly maturityLag?: Milliseconds | undefined;
  readonly objective?: "pareto" | "quality" | "cost" | "latency" | undefined;
  /** Default `0.01`. */
  readonly nonInferiorityMargin?: number | undefined;
  /** Default `0.10`. */
  readonly maxCostIncreaseRatio?: number | undefined;
}

export interface CreateExperimentInput {
  readonly name: string;
  readonly workflow: string;
  /** A tenant id, or `"*"`. */
  readonly tenantScope: string;
  readonly mode: ExperimentMode;
  /** Default `"thread"`. */
  readonly stickyBy?: StickyBy | undefined;
  readonly control: {
    readonly profile?: string | undefined;
    readonly buildId?: string | undefined;
  };
  /** `1..8` candidate canaries with individual shares. */
  readonly variants: readonly ExperimentVariantSpec[];
  readonly promotionMode?: PromotionMode | undefined;
  /** Default `4`. */
  readonly maxConcurrentShadows?: number | undefined;
  /** How long a queued shadow may wait for a worker before it is dropped (it holds its slot as long); default 1 h. A running one holds its slot as a live run its lease. */
  readonly shadowQueueTtl?: Milliseconds | undefined;
  /** Past this the experiment is `isStale`; default 14 days. */
  readonly maxDuration?: Milliseconds | undefined;
  readonly guardrails?: ExperimentGuardrails | undefined;
  readonly criteria?: ExperimentCriteria | undefined;
  /** How long a finished experiment is kept; default 30 days. */
  readonly ttl?: Milliseconds | undefined;
}
