import { TTL_DEFAULT } from "./defaults.js";
import { ExperimentNotFoundError, ExperimentStateError } from "./errors.js";
import {
  activeVariant,
  checkedMirrorRates,
  checkedVariant,
  checkedWeights,
} from "./experiment-input.js";
import type { ExperimentRecord, ExperimentVariantRecord } from "./record.js";
import { allocated, reweighted } from "./slot-ring.js";
import {
  ExperimentMode,
  FULL_BPS,
  type ExperimentVariantSpec,
  type VariantStatus,
} from "./types.js";

/** The changes of an experiment (#1665) as pure functions of the record: a lost compare-and-set decides again on the winner's. */

export const isOpen = (variant: ExperimentVariantRecord): boolean =>
  variant.status === "active" || variant.status === "ready-to-promote";

const isSplit = (record: ExperimentRecord): boolean => record.mode !== ExperimentMode.ShadowMirror;

/** The variant `variantId` of `record`. */
function variantOf(record: ExperimentRecord, variantId: string): ExperimentVariantRecord {
  const variant = record.variants.find((one) => one.variantId === variantId);
  if (variant === undefined)
    throw new ExperimentNotFoundError(`[experiment.not-found] no variant ${variantId}`);
  return variant;
}

/** Throws unless the experiment still runs. */
export function assertRunning(record: ExperimentRecord): void {
  if (record.status !== "active")
    throw new ExperimentStateError(
      `[experiment.state] experiment ${record.experimentId} is ${record.status}`,
    );
}

/** When a record that ended at `now` may go. */
const expiryOf = (record: ExperimentRecord, now: Date): Date =>
  new Date(now.getTime() + (record.ttl ?? TTL_DEFAULT));

/** `record` ended as aborted at `now` when no variant is open any more. */
function endedWhenClosed(record: ExperimentRecord, now: Date): ExperimentRecord {
  return record.variants.some(isOpen)
    ? record
    : { ...record, status: "aborted", endedAt: now, expiresAt: expiryOf(record, now) };
}

/** New weights for open variants and new variants; slots move only to and from control. */
export function reweightedRecord(
  record: ExperimentRecord,
  change: {
    readonly weights?: Readonly<Record<string, number>> | undefined;
    readonly addVariants?: readonly ExperimentVariantSpec[] | undefined;
  },
): ExperimentRecord {
  assertRunning(record);
  const weights = change.weights ?? {};
  for (const variantId of Object.keys(weights)) {
    const variant = variantOf(record, variantId);
    if (!isOpen(variant))
      throw new ExperimentStateError(
        `[experiment.state] variant ${variantId} is ${variant.status}`,
      );
  }
  const taken = new Set(record.variants.map((variant) => variant.variantId));
  const added = change.addVariants ?? [];
  for (const variant of added) {
    checkedVariant(record.mode, variant, taken);
    taken.add(variant.variantId);
  }
  const final: Record<string, number> = {
    ...Object.fromEntries(
      record.variants.filter(isOpen).map((variant) => [variant.variantId, variant.weightBps]),
    ),
    ...weights,
    ...Object.fromEntries(added.map((variant) => [variant.variantId, variant.weightBps])),
  };
  if (isSplit(record)) checkedWeights(final);
  else checkedMirrorRates(final);
  return {
    ...record,
    variants: [
      ...record.variants.map((variant) => ({
        ...variant,
        weightBps: weights[variant.variantId] ?? variant.weightBps,
      })),
      ...added.map(activeVariant),
    ],
    slotMap: isSplit(record) ? reweighted(record.slotMap, record.salt, final) : record.slotMap,
  };
}

/** A variant aborted: weight 0, its slots to control; the same record when it is already closed. */
export function abortedRecord(
  record: ExperimentRecord,
  variantId: string,
  by: "operator" | "guardrail",
  now: Date,
): ExperimentRecord {
  const variant = variantOf(record, variantId);
  if (!isOpen(variant)) return record;
  const status: VariantStatus = by === "guardrail" ? "aborted-by-guardrail" : "aborted-by-operator";
  const variants = record.variants.map((one) =>
    one === variant ? { ...one, weightBps: 0, status } : one,
  );
  const slotMap = isSplit(record)
    ? reweighted(record.slotMap, record.salt, { [variantId]: 0 })
    : record.slotMap;
  return endedWhenClosed({ ...record, variants, slotMap }, now);
}

/** A variant marked fit to promote (`ManualGate`); the same record when it is not open and active. */
export function readyRecord(record: ExperimentRecord, variantId: string): ExperimentRecord {
  const variant = variantOf(record, variantId);
  if (variant.status !== "active") return record;
  return {
    ...record,
    variants: record.variants.map((one) =>
      one === variant ? { ...one, status: "ready-to-promote" as const } : one,
    ),
  };
}

/** One variant promoted to the whole ring, the other open ones aborted. */
export function promotedRecord(
  record: ExperimentRecord,
  variantId: string,
  now: Date,
): ExperimentRecord {
  assertRunning(record);
  const variant = variantOf(record, variantId);
  if (!isSplit(record) || !isOpen(variant))
    throw new ExperimentStateError(`[experiment.state] variant ${variantId} cannot be promoted`);
  const variants = record.variants.map((one) => {
    if (one.variantId === variantId)
      return { ...one, weightBps: FULL_BPS, status: "promoted" as const };
    return isOpen(one) ? { ...one, weightBps: 0, status: "aborted-by-operator" as const } : one;
  });
  return {
    ...record,
    variants,
    slotMap: allocated(record.salt, { [variantId]: FULL_BPS }),
    status: "promoted",
    endedAt: now,
    expiresAt: expiryOf(record, now),
  };
}
