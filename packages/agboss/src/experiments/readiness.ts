import { criteriaOf } from "./defaults.js";
import { variantOf, weightedSince } from "./experiment-changes.js";
import type { ExperimentRecord, ExperimentVariantRecord } from "./record.js";
import type { VariantVerdict } from "./verdict.js";

/** The mark of a variant fit to promote (#1665, `ManualGate`): what an operator's gate answers by. It holds as long as the figures carry it. */

/**
 * Whether the variant may be advanced: it has traffic, and has had its weight for the observation window — what was seen at another
 * weight does not count for this one. One an operator gave weight 0 is held there, whatever its pinned threads still show.
 */
export const isSettled = (
  record: ExperimentRecord,
  variant: ExperimentVariantRecord,
  now: Date,
): boolean =>
  variant.weightBps > 0 &&
  now.getTime() - weightedSince(record, variant).getTime() >=
    criteriaOf(record.criteria ?? {}).minObservationWindow;

/** Whether nothing but holds nobody could read keeps the variant from a promotion: that says nothing against its figures. */
const isUnreadAlone = ({ reasons }: VariantVerdict): boolean =>
  reasons.length > 0 && reasons.every(({ code }) => code === "holds-unknown");

/** The marked of the `open` variants that are not shown fit any more; one that could not be read, or whose holds could not, keeps its mark until it can. */
export const fallenOf = (
  open: readonly ExperimentVariantRecord[],
  verdicts: Readonly<Record<string, VariantVerdict>>,
): readonly ExperimentVariantRecord[] =>
  open.filter(({ status, variantId }) => {
    const verdict = verdicts[variantId];
    if (verdict === undefined || isUnreadAlone(verdict)) return false;
    // a rollback closes the variant, its mark with it
    return (
      status === "ready-to-promote" && verdict.kind !== "promote" && verdict.kind !== "rollback"
    );
  });

/**
 * `record` with the variant's mark set, or taken back; the same record when it is so already, or when the variant is not open. With
 * `fromBps`, only while the variant has that weight: the mark is of the weight that was judged.
 */
export function markedRecord(
  record: ExperimentRecord,
  variantId: string,
  isReady: boolean,
  fromBps?: number,
): ExperimentRecord {
  const variant = variantOf(record, variantId);
  if (fromBps !== undefined && variant.weightBps !== fromBps) return record;
  if (variant.status !== (isReady ? "active" : "ready-to-promote")) return record;
  const status = isReady ? ("ready-to-promote" as const) : ("active" as const);
  return {
    ...record,
    variants: record.variants.map((one) => (one === variant ? { ...one, status } : one)),
  };
}
