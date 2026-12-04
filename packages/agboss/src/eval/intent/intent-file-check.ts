import { ledgerFinding, LedgerCode, type LedgerFinding } from "../../trust/ledger.js";
import type { CurrentIntent, IntentCheckContext } from "./intent-check-types.js";
import { intentItemIdOf, scopeProblemsOf, type IntentChange } from "./intent-change.js";

/** `supersedes` names an intent change of the same workflow, and the chain does not loop. */
function chainFindings(
  intents: ReadonlyMap<string, CurrentIntent>,
  itemId: string,
  intent: IntentChange,
): LedgerFinding[] {
  const seen = new Set([itemId]);
  let next: IntentChange = intent;
  while (next.supersedes !== undefined) {
    const id: string = intentItemIdOf({ workflow: next.workflow, id: next.supersedes });
    if (seen.has(id))
      return [
        ledgerFinding(LedgerCode.IntentChain, `${itemId}: its supersedes chain loops at ${id}`, {
          itemId,
        }),
      ];
    seen.add(id);
    const following = intents.get(id)?.intent;
    if (following === undefined)
      return [
        ledgerFinding(
          LedgerCode.IntentChain,
          `${itemId}: supersedes ${id}, which no intent change file of the workflow holds`,
          { itemId },
        ),
      ];
    next = following;
  }
  return [];
}

/** The scope problems of one intent change that count: an invariant always, an empty scope once it is signed. */
function scopeFindings(itemId: string, intent: IntentChange, signed: boolean): LedgerFinding[] {
  return scopeProblemsOf(intent).flatMap((problem) => {
    const invariant = problem.includes("invariant");
    if (!invariant && !signed) return [];
    return [
      ledgerFinding(
        invariant ? LedgerCode.IntentCoversInvariant : LedgerCode.IntentScope,
        `${itemId}: ${problem}`,
        { itemId },
      ),
    ];
  });
}

/** Findings about the intent change files themselves: an invariant in the scope, an empty signed scope, a broken chain. */
export function intentFileFindings(context: IntentCheckContext): LedgerFinding[] {
  const { intents } = context.input;
  return [...intents].flatMap(([itemId, { intent, hash }]) => {
    const signed = context.all.some(
      (one) => one.entry.itemId === itemId && one.entry.surfaceHash === hash,
    );
    return [
      ...scopeFindings(itemId, intent, signed),
      ...(intent.supersedes === undefined ? [] : chainFindings(intents, itemId, intent)),
    ];
  });
}
