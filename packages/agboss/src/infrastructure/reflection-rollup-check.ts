import { AGBossError } from "../core/errors.js";
import { NO_METRICS, NO_NODE } from "./reflection-rollup-merge.js";
import type {
  NodeRollupMetrics,
  ReflectionAnomalySample,
  ReflectionBucketMetrics,
  ReflectionRollupDelta,
} from "./reflection-rollup-types.js";

/**
 * What a rollup store refuses before it writes (#1664): a counter that is no count would stay in its bucket until the rollup
 * expires, and a name that is a member of every object would reach the prototype of whoever reads the row.
 */

/** A delta (or its sample) that a rollup store refused; nothing was written. */
export class ReflectionDeltaInvalidError extends AGBossError {
  static override readonly code: string = "reflection.invalid-delta";
}

const HISTOGRAM_LENGTH = 9;
const FORBIDDEN_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

type Counters = ReflectionBucketMetrics | NodeRollupMetrics;

const isCount = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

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
  isCount(value) ? undefined : "a count is negative or no finite number";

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
    return isHistogram(value) ? undefined : `${field} is no histogram of 9 counts`;
  // opened minus closed: the one number of a delta that may go down
  if (field === "openPausedRuns")
    return Number.isFinite(value) ? undefined : `${field} is no finite number`;
  return isCount(value) ? undefined : `${field} is negative or no finite number`;
}

function invalidSample(sample: ReflectionAnomalySample): string | undefined {
  if (!isValidDate(sample.recordedAt)) return "the sample's recordedAt is no valid Date";
  if (!isValidDate(sample.expiresAt)) return "the sample's expiresAt is no valid Date";
  if (!isCount(sample.spendMicros))
    return "the sample's spendMicros is negative or no finite number";
  if (!isCount(sample.durationMs)) return "the sample's durationMs is negative or no finite number";
  return undefined;
}

function invalidityOf(
  delta: ReflectionRollupDelta,
  sample: ReflectionAnomalySample | undefined,
): string | undefined {
  if (!Number.isFinite(delta.bucketStartMs)) return "bucketStartMs is no finite number";
  if (!Number.isFinite(delta.bucketWidthMs) || delta.bucketWidthMs <= 0)
    return "bucketWidthMs is not a positive number";
  if (!isValidDate(delta.expiresAt)) return "expiresAt is no valid Date";
  if (!Number.isInteger(delta.anomalyReservoirPerBucket) || delta.anomalyReservoirPerBucket < 0)
    return "anomalyReservoirPerBucket is no whole number from 0";
  return (
    invalidCounter(delta.metrics, NO_METRICS) ??
    (sample === undefined ? undefined : invalidSample(sample))
  );
}

/**
 * Refuses a write that is no delta — what a store calls first in `recordRunDelta` and `recordFeedbackDelta`, before it reads
 * or writes anything: throws `ReflectionDeltaInvalidError`, naming the field and never a value.
 */
export function assertReflectionWrite(
  delta: ReflectionRollupDelta,
  sample?: ReflectionAnomalySample,
): void {
  const reason = invalidityOf(delta, sample);
  if (reason !== undefined)
    throw new ReflectionDeltaInvalidError(
      `[reflection.invalid-delta] the reflection rollup was refused, nothing was written: ${reason}`,
    );
}
