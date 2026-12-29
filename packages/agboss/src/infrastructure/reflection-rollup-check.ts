import { AGBossError } from "../core/errors.js";
import {
  feedbackAsBucketDelta,
  LATENCY_BOUNDS_MS,
  NO_METRICS,
  NO_NODE,
} from "./reflection-rollup-merge.js";
import type {
  NodeRollupMetrics,
  ReflectionAnomalySample,
  ReflectionBucketDelta,
  ReflectionBucketMetrics,
  ReflectionFeedbackDelta,
  ReflectionRollupDelta,
} from "./reflection-rollup-types.js";
import type {
  ReflectionScoreClaim,
  ReflectionScoreKey,
  ReflectionScoreSettlement,
} from "./reflection-score-types.js";

/**
 * What a rollup store refuses before it writes (#1664): a counter that is no count would stay in its bucket until the rollup
 * expires, and a name that is a member of every object would reach the prototype of whoever reads the row.
 */

/** What a `ReflectionDeltaInvalidError` is made of. */
export interface ReflectionDeltaInvalidErrorOptions {
  /** The field that is wrong and what is wrong with it, never its value. */
  readonly reason: string;
  readonly cause?: unknown;
}

/** A delta (or its sample) that a rollup store refused; nothing was written. */
export class ReflectionDeltaInvalidError extends AGBossError {
  static override readonly code = "reflection.invalid-delta" as const;
  declare readonly code: typeof ReflectionDeltaInvalidError.code;
  override name = "ReflectionDeltaInvalidError";
  /** The field that is wrong and what is wrong with it, never its value. */
  readonly reason: string;

  constructor(options: ReflectionDeltaInvalidErrorOptions) {
    super(
      `[reflection.invalid-delta] the reflection rollup was refused, nothing was written: ${options.reason}`,
      { cause: options.cause },
    );
    this.reason = options.reason;
  }
}

const HISTOGRAM_LENGTH = LATENCY_BOUNDS_MS.length + 1;
const FORBIDDEN_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

type Counters = ReflectionBucketMetrics | NodeRollupMetrics;

const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && Number(value) >= 0;

/** A duration may be a fraction of a millisecond, unlike a count. */
const isDuration = (value: unknown): boolean =>
  typeof value === "number" && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

const isValidDate = (value: unknown): boolean =>
  value instanceof Date && Number.isFinite(value.getTime());

const isHistogram = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === HISTOGRAM_LENGTH &&
  // `every` passes over a hole
  Array.from(value as readonly unknown[]).every(isCount);

/** The first entry of a map by name that may not be kept, as `<field>: <why>`; the name itself is never told. */
function invalidEntry(
  field: string,
  entries: unknown,
  check: (value: unknown) => string | undefined,
): string | undefined {
  if (typeof entries !== "object" || entries === null) return `${field}: no entries by name`;
  for (const [name, value] of Object.entries(entries)) {
    if (FORBIDDEN_NAMES.has(name)) return `${field}: ${name} is a name no entry may have`;
    const reason = check(value);
    if (reason !== undefined) return `${field}: ${reason}`;
  }
  return undefined;
}

const invalidCount = (value: unknown): string | undefined =>
  isCount(value) ? undefined : "a count is no whole number from 0";

/** The first field of `counters` that is not what `shape` says it is: a histogram, a map by name, a count. */
function invalidCounter(counters: unknown, shape: Counters): string | undefined {
  if (typeof counters !== "object" || counters === null) return "no counters";
  const given = new Map<string, unknown>(Object.entries(counters));
  for (const [field, zero] of Object.entries(shape)) {
    const reason = invalidField(field, given.get(field), Array.isArray(zero));
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function invalidField(field: string, value: unknown, holdsLatencies: boolean): string | undefined {
  if (field === "nodes") return invalidEntry(field, value, (node) => invalidCounter(node, NO_NODE));
  if (field === "errorCodeCounts") return invalidEntry(field, value, invalidCount);
  if (holdsLatencies)
    return isHistogram(value)
      ? undefined
      : `${field} is no histogram of ${String(HISTOGRAM_LENGTH)} counts`;
  return isCount(value) ? undefined : `${field} is no whole number from 0`;
}

/** The first key a sample does not share with its delta: a sample of another tenant, run, workflow or slice is nobody's. */
function foreignKeyOf(
  delta: ReflectionBucketDelta,
  sample: ReflectionAnomalySample,
): string | undefined {
  const pairs: readonly (readonly [string, unknown, unknown])[] = [
    ["tenantId", sample.tenantId, delta.tenantId],
    ["executionId", sample.executionId, delta.rootExecutionId],
    ["workflow", sample.workflow, delta.workflow],
    ["experimentId", sample.experimentId ?? "", delta.experimentId],
    ["variantId", sample.variantId ?? "", delta.variantId],
    ["isShadowDryRun", sample.isShadowDryRun === true, delta.isShadowDryRun],
  ];
  return pairs.find(([, own, given]) => own !== given)?.[0];
}

function invalidSample(
  delta: ReflectionBucketDelta,
  sample: ReflectionAnomalySample,
): string | undefined {
  const foreign = foreignKeyOf(delta, sample);
  if (foreign !== undefined) return `the sample's ${foreign} is not its delta's`;
  if (!isValidDate(sample.recordedAt)) return "the sample's recordedAt is no valid Date";
  if (!isValidDate(sample.expiresAt)) return "the sample's expiresAt is no valid Date";
  if (!isCount(sample.spendMicros)) return "the sample's spendMicros is no whole number from 0";
  if (!isDuration(sample.durationMs)) return "the sample's durationMs is no duration";
  return undefined;
}

/** The phases a run is counted in, and those of its pauses, each with the pause's name. */
const RUN_PHASE = /^(?:held|ended|pause-(?:opened|cohort|stalled|closed):[\w-]{1,64})$/;

/** What counts a run once: its phase and until when. */
function invalidOnce(delta: ReflectionRollupDelta): string | undefined {
  if (!RUN_PHASE.test(delta.runPhase)) return "runPhase is no phase of a run or a pause";
  return isValidDate(delta.countedUntil) ? undefined : "countedUntil is no valid Date";
}

/** Where a delta goes and for how long. */
function invalidKey(delta: ReflectionBucketDelta): string | undefined {
  if (typeof delta.rootExecutionId !== "string" || delta.rootExecutionId === "")
    return "rootExecutionId is empty";
  if (!Number.isSafeInteger(delta.bucketStartMs)) return "bucketStartMs is no whole number";
  if (!Number.isSafeInteger(delta.bucketWidthMs) || delta.bucketWidthMs <= 0)
    return "bucketWidthMs is no whole number from 1";
  if (!isValidDate(delta.expiresAt)) return "expiresAt is no valid Date";
  if (!Number.isInteger(delta.anomalyReservoirPerBucket) || delta.anomalyReservoirPerBucket < 0)
    return "anomalyReservoirPerBucket is no whole number from 0";
  return undefined;
}

const invalidityOf = (
  delta: ReflectionBucketDelta,
  sample: ReflectionAnomalySample | undefined,
): string | undefined =>
  invalidKey(delta) ??
  invalidCounter(delta.metrics, NO_METRICS) ??
  (sample === undefined ? undefined : invalidSample(delta, sample));

const isRunDelta = (
  delta: ReflectionRollupDelta | ReflectionFeedbackDelta,
): delta is ReflectionRollupDelta => "metrics" in delta;

/**
 * Refuses a write that is no delta — what a store calls first in `recordRunDelta` and `recordFeedbackDelta`, before it reads
 * or writes anything: throws `ReflectionDeltaInvalidError`, naming the field and never a value.
 */
export function assertReflectionWrite(
  delta: ReflectionRollupDelta | ReflectionFeedbackDelta,
  sample?: ReflectionAnomalySample,
): void {
  const reason = isRunDelta(delta)
    ? (invalidOnce(delta) ?? invalidityOf(delta, sample))
    : invalidityOf(feedbackAsBucketDelta(delta), sample);
  if (reason !== undefined) throw new ReflectionDeltaInvalidError({ reason });
}

/** Refuses the limit of a read or a sweep that is no whole number from 1 with a `RangeError`: what every store calls first. */
export function assertReflectionLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError("a reflection read's or sweep's limit is a positive whole number");
}

/** The first of the names of a score that is no text. */
const unnamedOf = (score: ReflectionScoreKey & { readonly claimId: string }): string | undefined =>
  (["tenantId", "rootExecutionId", "judgeHash", "claimId"] as const).find(
    (field) => typeof score[field] !== "string" || score[field] === "",
  );

function invalidClaim(claim: ReflectionScoreClaim): string | undefined {
  const date = (["claimedAt", "claimedUntil", "expiresAt"] as const).find(
    (field) => !isValidDate(claim[field]),
  );
  if (date !== undefined) return `the claim's ${date} is no valid Date`;
  if (claim.claimedUntil <= claim.claimedAt)
    return "the claim's claimedUntil is not after claimedAt";
  if (claim.expiresAt < claim.claimedUntil) return "the claim's expiresAt is before claimedUntil";
  return undefined;
}

const hasVerdict = ({ metrics }: ReflectionBucketDelta): boolean =>
  metrics.judgePassedRuns + metrics.judgeFailedRuns > 0;

function invalidSettlement(settlement: ReflectionScoreSettlement): string | undefined {
  const { state, passed, delta, tenantId, rootExecutionId } = settlement;
  if (!["scored", "failed", "released"].includes(state)) return "the settlement's state is none";
  if ((state === "scored") !== (typeof passed === "boolean"))
    return "the settlement's passed goes with a scored run only";
  if (!isCount(settlement.spendMicros))
    return "the settlement's spendMicros is no whole number from 0";
  if (!isCount(settlement.tokens)) return "the settlement's tokens is no whole number from 0";
  if (delta === undefined) return undefined;
  if (state !== "scored" && hasVerdict(delta))
    return "the settlement's delta has a verdict its state has not";
  if (delta.tenantId !== tenantId || delta.rootExecutionId !== rootExecutionId)
    return "the settlement's delta is of another run";
  return invalidityOf(delta, undefined);
}

/** Refuses what is no claim with `ReflectionDeltaInvalidError`, naming the field: what a store calls first in `claimScore`. */
export function assertReflectionScoreClaim(claim: ReflectionScoreClaim): void {
  const unnamed = unnamedOf(claim);
  const reason = unnamed === undefined ? invalidClaim(claim) : `the claim's ${unnamed} is empty`;
  if (reason !== undefined) throw new ReflectionDeltaInvalidError({ reason });
}

/** Refuses what is no settlement with `ReflectionDeltaInvalidError`, naming the field: what a store calls first in `settleScore`. */
export function assertReflectionScoreSettlement(settlement: ReflectionScoreSettlement): void {
  const unnamed = unnamedOf(settlement);
  const reason =
    unnamed === undefined ? invalidSettlement(settlement) : `the settlement's ${unnamed} is empty`;
  if (reason !== undefined) throw new ReflectionDeltaInvalidError({ reason });
}
