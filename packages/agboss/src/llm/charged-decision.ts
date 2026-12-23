import { recordedDecision } from "../finops/decision-price.js";
import { partialDecisionRecord, withDecisionSpend } from "../finops/failed-decision.js";
import { reportToFrame } from "../finops/report-to-frame.js";
import { NO_PROVIDER } from "../finops/no-provider.js";
import type { UsageRecord } from "../finops/usage.js";
import type { ModelPricing } from "../models/model-pricing.js";
import { factOf, originalErrorOf, type BilledDecision } from "../models/transport/failed-call.js";
import { partialSpendOf } from "../models/transport/stream-partial.js";
import { servedDecisionOf } from "./decisions-failover.js";

/** Who asks a decision, of which model and provider, and how it is priced. */
export interface DecisionCharge {
  readonly caller: string;
  readonly model: string;
  readonly provider?: string | undefined;
  readonly pricing?: ModelPricing | undefined;
}

/** What a failed decision was billed, provider by provider: its chain's shares, else the one asked. */
function sharesOf(charge: DecisionCharge, error: unknown): readonly BilledDecision[] {
  const chain = factOf(error, "decisions");
  if (chain !== undefined) return chain;
  const spend = partialSpendOf(error);
  return spend === undefined
    ? []
    : [{ provider: charge.provider ?? NO_PROVIDER, model: charge.model, spend }];
}

/**
 * One decision asked through `ask` (review 0.1.4 M2): a provider whose answer broke off was billed, so what it used is
 * recorded under it — reported to the step when another provider went on to answer, carried by the error
 * (`decisionSpendOf`) when none did. The answer's own spend is its reader's to record.
 */
export async function chargedDecision(
  charge: DecisionCharge,
  ask: () => Promise<unknown>,
): Promise<unknown> {
  const recordOf = ({ provider, model, spend }: BilledDecision): UsageRecord =>
    recordedDecision(
      partialDecisionRecord({ caller: charge.caller, model, provider }, spend),
      undefined,
      model,
      charge.pricing,
    );
  try {
    const raw = await ask();
    reportToFrame((servedDecisionOf(raw)?.earlier ?? []).map(recordOf));
    return raw;
  } catch (error) {
    const records = sharesOf(charge, error).map(recordOf);
    const last = records.at(-1);
    if (last === undefined) throw error;
    reportToFrame(records.slice(0, -1));
    throw withDecisionSpend(originalErrorOf(error), last);
  }
}
