import { nextStepOf, variantOf } from "./experiment-changes.js";
import type { ExperimentService } from "./experiment-service.js";
import { idOf, type ReportParts } from "./monitor-report.js";
import type { ExperimentRecord, ExperimentVariantRecord } from "./record.js";
import { PromotionMode } from "./types.js";

/** What moves a variant that is fit to promote. */
export type AdvanceService = Pick<ExperimentService, "markReady" | "promote" | "step">;

/**
 * The variant marked (`ManualGate`), stepped or promoted (`AutoProgressive`) from the weight it was judged at; one an operator
 * reweighted since is left as it is, and nothing is reported of it (#1665). `true` when it was promoted.
 */
export async function advanced(
  service: AdvanceService,
  record: ExperimentRecord,
  variant: ExperimentVariantRecord,
  report: ReportParts,
): Promise<boolean> {
  const at = idOf(record, variant);
  const { weightBps } = variant;
  if (record.promotionMode !== PromotionMode.AutoProgressive) {
    if (variant.status !== "active") return false;
    const marked = await service.markReady(at.experimentId, at.variantId, weightBps);
    if (variantOf(marked, at.variantId).status === "ready-to-promote") report.ready.push(at);
    return false;
  }
  const next = nextStepOf(variant);
  if (next !== undefined) {
    const stepped = await service.step(at.experimentId, at.variantId, weightBps);
    if (variantOf(stepped, at.variantId).weightBps === next) report.stepped.push(at);
    return false;
  }
  const { status } = await service.promote(at.experimentId, at.variantId, weightBps);
  if (status !== "promoted") return false;
  report.promoted.push(at);
  return true;
}
