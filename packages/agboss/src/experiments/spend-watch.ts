import { isOpen } from "./experiment-changes.js";
import { spendCapOf } from "./experiment-spend.js";
import { idOf, messageOf, type ReportParts } from "./monitor-report.js";
import type { ExperimentRecord, ExperimentVariantRecord } from "./record.js";

export interface SpendDeps {
  /** What the runs of the variant spent (USD), from the cost ledger: read when the variant has a cap. */
  readonly readSpend: (experimentId: string, variantId: string) => Promise<number>;
}

/** The open variants of a split, none of `gone`, that spent their cap by the ledger; one whose spend cannot be read is reported. */
export async function overspentOf(
  { readSpend }: SpendDeps,
  record: ExperimentRecord,
  gone: ReadonlySet<string>,
  report: ReportParts,
): Promise<readonly ExperimentVariantRecord[]> {
  const over: ExperimentVariantRecord[] = [];
  for (const variant of record.variants) {
    const cap = spendCapOf(record, variant);
    if (cap === undefined || !isOpen(variant) || gone.has(variant.variantId)) continue;
    const at = idOf(record, variant);
    try {
      if ((await readSpend(at.experimentId, at.variantId)) >= cap) over.push(variant);
    } catch (error) {
      report.failed.push({ ...at, message: messageOf(error) });
    }
  }
  return over;
}
