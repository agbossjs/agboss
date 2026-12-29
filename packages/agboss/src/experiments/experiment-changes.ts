import { TTL_DEFAULT } from "./defaults.js";
import { ExperimentNotFoundError, ExperimentStateError } from "./errors.js";
import {
  activeVariant,
  checkedMirrorRates,
  checkedSteps,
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

/** Whether the experiment is over: it routes nothing any more and only its retention is left. */
export const isEnded = (record: ExperimentRecord): boolean => record.endedAt !== undefined;

/** Whether roots may be sent to the variant: it is open, or it won and its experiment is not closed. */
export const isServing = (record: ExperimentRecord, variant: ExperimentVariantRecord): boolean =>
  !isEnded(record) && (isOpen(variant) || variant.status === "promoted");

export const isSplit = (record: Pick<ExperimentRecord, "mode">): boolean =>
  record.mode !== ExperimentMode.ShadowMirror;

/** The variant `variantId` of `record`. */
export function variantOf(record: ExperimentRecord, variantId: string): ExperimentVariantRecord {
  const variant = record.variants.find((one) => one.variantId === variantId);
  if (variant === undefined)
    throw new ExperimentNotFoundError({
      message: `[experiment.not-found] no variant ${variantId}`,
    });
  return variant;
}

/** Throws unless the experiment still runs. */
export function assertRunning(record: ExperimentRecord): void {
  if (record.status !== "active")
    throw new ExperimentStateError({
      message: `[experiment.state] experiment ${record.experimentId} is ${record.status}`,
    });
}

/** `record` over at `now`: kept for its `ttl` from then. */
const endedAt = (record: ExperimentRecord, now: Date): ExperimentRecord => ({
  ...record,
  endedAt: now,
  expiresAt: new Date(now.getTime() + (record.ttl ?? TTL_DEFAULT)),
});

/** The weights of the open variants after a reweight: refused when one is unknown or closed, or when they do not fit. */
function checkedChange(
  record: ExperimentRecord,
  weights: Readonly<Record<string, number>>,
  added: readonly ExperimentVariantSpec[],
): Record<string, number> {
  for (const variantId of Object.keys(weights)) {
    const variant = variantOf(record, variantId);
    if (!isOpen(variant))
      throw new ExperimentStateError({
        message: `[experiment.state] variant ${variantId} is ${variant.status}`,
      });
  }
  const taken = new Set(record.variants.map((variant) => variant.variantId));
  for (const variant of added) {
    checkedVariant(record.mode, variant, taken);
    taken.add(variant.variantId);
  }
  const open = [
    ...record.variants
      .filter(isOpen)
      .map((one) => ({ ...one, weightBps: weights[one.variantId] ?? one.weightBps })),
    ...added,
  ];
  const final = Object.fromEntries(open.map((one) => [one.variantId, one.weightBps]));
  if (!isSplit(record)) checkedMirrorRates(final);
  else {
    checkedWeights(final);
    // the steps a variant is past already are no plan any more
    checkedSteps(
      open.map((one) => ({
        ...one,
        stepsBps: added.includes(one)
          ? one.stepsBps
          : one.stepsBps?.filter((step) => step > one.weightBps),
      })),
    );
  }
  return final;
}

/** New weights for open variants and new variants; slots move only to and from control. */
export function reweightedRecord(
  record: ExperimentRecord,
  change: {
    readonly weights?: Readonly<Record<string, number>> | undefined;
    readonly addVariants?: readonly ExperimentVariantSpec[] | undefined;
  },
  now: Date,
): ExperimentRecord {
  assertRunning(record);
  const { weights = {}, addVariants: added = [] } = change;
  const final = checkedChange(record, weights, added);
  return {
    ...record,
    variants: [
      ...record.variants.map((variant) => {
        const weightBps = weights[variant.variantId] ?? variant.weightBps;
        return weightBps === variant.weightBps
          ? variant
          : // fit to promote at the old weight says nothing of the new one
            { ...variant, weightBps, weightedAt: now, status: "active" as const };
      }),
      ...added.map((variant) => ({ ...activeVariant(variant), weightedAt: now })),
    ],
    slotMap: isSplit(record) ? reweighted(record.slotMap, record.salt, final) : record.slotMap,
  };
}

/** Since when the variant has its weight. */
export const weightedSince = (record: ExperimentRecord, variant: ExperimentVariantRecord): Date =>
  variant.weightedAt ?? record.createdAt;

/** The step behind the weight a variant has; `undefined` when it went through them all, or has none. */
export const nextStepOf = ({
  weightBps,
  stepsBps = [],
}: Pick<ExperimentVariantRecord, "weightBps" | "stepsBps">): number | undefined =>
  stepsBps.find((step) => step > weightBps);

/**
 * The variant at its next step. With `fromBps`, only while it has that weight — else the record as it is, so of two monitors that
 * read one verdict only the first moves it.
 */
export function steppedRecord(
  record: ExperimentRecord,
  variantId: string,
  now: Date,
  fromBps?: number,
): ExperimentRecord {
  assertRunning(record);
  const variant = variantOf(record, variantId);
  if (fromBps !== undefined && variant.weightBps !== fromBps) return record;
  const next = nextStepOf(variant);
  if (next === undefined)
    throw new ExperimentStateError({
      message: `[experiment.state] variant ${variantId} has no step after ${String(variant.weightBps / 100)} %: promote it`,
    });
  return reweightedRecord(record, { weights: { [variantId]: next } }, now);
}

/** A variant aborted: weight 0, its slots to control; the same record when nothing is sent to it any more. */
export function abortedRecord(
  record: ExperimentRecord,
  variantId: string,
  by: "operator" | "guardrail",
  now: Date,
): ExperimentRecord {
  const variant = variantOf(record, variantId);
  if (!isServing(record, variant)) return record;
  const status: VariantStatus = by === "guardrail" ? "aborted-by-guardrail" : "aborted-by-operator";
  const next: ExperimentRecord = {
    ...record,
    variants: record.variants.map((one) =>
      one === variant ? { ...one, weightBps: 0, status } : one,
    ),
    slotMap: isSplit(record)
      ? reweighted(record.slotMap, record.salt, { [variantId]: 0 })
      : record.slotMap,
  };
  return next.variants.some(isOpen) ? next : endedAt({ ...next, status: "aborted" }, now);
}

/**
 * One variant promoted, the other open ones aborted. Of a split it has the whole ring from now on, until the experiment is closed;
 * of a shadow mirror the decision is recorded and the experiment is over: a shadow serves nobody. With `fromBps`, only while the
 * variant has that weight — else the record as it is: what was judged at one weight says nothing of another.
 */
export function promotedRecord(
  record: ExperimentRecord,
  variantId: string,
  now: Date,
  fromBps?: number,
): ExperimentRecord {
  assertRunning(record);
  const promotable = variantOf(record, variantId);
  if (fromBps !== undefined && promotable.weightBps !== fromBps) return record;
  if (!isOpen(promotable))
    throw new ExperimentStateError({
      message: `[experiment.state] variant ${variantId} cannot be promoted`,
    });
  const weightBps = isSplit(record) ? FULL_BPS : 0;
  const variants = record.variants.map((one) => {
    if (one.variantId === variantId) return { ...one, weightBps, status: "promoted" as const };
    return isOpen(one) ? { ...one, weightBps: 0, status: "aborted-by-operator" as const } : one;
  });
  const promoted: ExperimentRecord = { ...record, variants, status: "promoted" };
  return isSplit(record)
    ? { ...promoted, slotMap: allocated(record.salt, { [variantId]: FULL_BPS }) }
    : endedAt(promoted, now);
}

/** A promoted experiment closed: its winner is the default in code by now, so nothing is routed any more. */
export function closedRecord(record: ExperimentRecord, now: Date): ExperimentRecord {
  if (record.status === "completed" || (record.status === "promoted" && isEnded(record)))
    return record;
  if (record.status !== "promoted")
    throw new ExperimentStateError({
      message: `[experiment.state] experiment ${record.experimentId} is ${record.status}: only a promoted one is closed — promote a variant or abort it`,
    });
  const variants = record.variants.map((one) => ({ ...one, weightBps: 0 }));
  return endedAt(
    { ...record, variants, slotMap: allocated(record.salt, {}), status: "completed" },
    now,
  );
}
