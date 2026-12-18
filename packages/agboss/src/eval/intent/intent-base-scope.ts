import { isRetirement, type VerifiedRecord } from "../../trust/ledger.js";
import type { IntentCheckContext } from "./intent-check-types.js";

/** What an item was when the base signed it, for the scope of an intent change (#1589): its nodes, and the cases of its suite. */

/** The suite a `case:<suite>/<case>` or a `suite-policy:<suite>` belongs to. */
export const suiteOf = (itemId: string): string | undefined => {
  if (itemId.startsWith("suite-policy:")) return itemId.slice("suite-policy:".length);
  if (!itemId.startsWith("case:")) return undefined;
  const name = itemId.slice("case:".length);
  return name.includes("/") ? name.slice(0, name.indexOf("/")) : undefined;
};

/** The nodes of the records an item had when the base signed it: what they recorded, else what the base's source says; none when one cannot be known. */
export function baseNodesOf(
  context: IntentCheckContext,
  itemId: string,
  before: readonly VerifiedRecord[],
): readonly string[] | undefined {
  const suite = suiteOf(itemId);
  const fallback = context.input.fallbackNodes;
  const nodes = before.map(
    (one) =>
      one.entry.nodes ??
      fallback?.get(one.entry.itemId) ??
      (suite === undefined ? undefined : fallback?.get(`suite-policy:${suite}`)),
  );
  if (nodes.length === 0 || nodes.some((one) => one === undefined)) return undefined;
  return [...new Set(nodes.flatMap((one) => one ?? []))].sort();
}

/** Every case of the suite that was signed and not retired before the record: what retiring the suite's policy leaves without a guard. */
export function activeCasesOf(
  context: IntentCheckContext,
  record: VerifiedRecord,
  suite: string,
): readonly string[] {
  const latest = new Map<string, VerifiedRecord>();
  for (const one of context.all) {
    if (context.at(one) >= context.at(record)) continue;
    if (!one.entry.itemId.startsWith(`case:${suite}/`)) continue;
    if (one.signer.status === "revoked") continue;
    latest.set(one.entry.itemId, one);
  }
  return [...latest]
    .filter(([, one]) => !isRetirement(one.entry.changeKind))
    .map(([id]) => id)
    .sort();
}
