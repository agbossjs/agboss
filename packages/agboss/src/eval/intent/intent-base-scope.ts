import { isRetirement, type VerifiedRecord } from "../../trust/ledger.js";
import type { IntentCheckContext } from "./intent-check-types.js";

/** What an item was when the base signed it, for the scope of an intent change (#1589): its nodes, and the cases of its suite. */

const POLICY = "suite-policy:";

/** The suite a `case:<suite>/<case>` or a `suite-policy:<suite>` belongs to. */
export const suiteOf = (itemId: string): string | undefined =>
  itemId.startsWith(POLICY) ? itemId.slice(POLICY.length) : /^case:([^/]+)\//u.exec(itemId)?.[1];

/** The nodes of the records an item had when the base signed it: what they recorded, else what the base's source says; none when one cannot be known. */
export function baseNodesOf(
  context: IntentCheckContext,
  itemId: string,
  before: readonly VerifiedRecord[],
): readonly string[] | undefined {
  const suite = suiteOf(itemId);
  const fallback = context.input.fallbackNodes;
  const union = new Set<string>();
  if (before.length === 0) return undefined;
  for (const one of before) {
    const own =
      one.entry.nodes ??
      fallback?.get(one.entry.itemId) ??
      (suite === undefined ? undefined : fallback?.get(`${POLICY}${suite}`));
    if (own === undefined) return undefined;
    for (const node of own) union.add(node);
  }
  return [...union].sort();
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

/** For a suite's policy: the cases of its suite that were signed and not retired before the record; none for any other item. */
export const suiteCaseIdsOf = (
  context: IntentCheckContext,
  record: VerifiedRecord,
  itemId: string,
): readonly string[] | undefined =>
  itemId.startsWith(POLICY)
    ? activeCasesOf(context, record, itemId.slice(POLICY.length))
    : undefined;
