import {
  ChangeKind,
  isRetirement,
  ledgerFinding,
  LedgerCode,
  type ApprovalLedgerEntry,
  type LedgerFinding,
  type VerifiedRecord,
} from "../../trust/ledger.js";
import type { CurrentIntent, IntentCheckContext } from "./intent-check-types.js";
import { whyIntentDoesNotCover, type IntentTarget } from "./intent-change.js";
import { ALL_COHORT } from "../suite/cohorts.js";

/**
 * What the ledger's records that rewrite or retire a guarded item must hold to (#1449): the cited intent change is a
 * signed item that is not retired, and its scope covers what the case was when the base signed it.
 */

/** The intent change file the record cites when it was approved (at its current content, by a signer not revoked) and not retired before the record was signed; why not otherwise. */
function citedOf(
  context: IntentCheckContext,
  record: VerifiedRecord,
  itemId: string,
): CurrentIntent | string {
  const current = context.input.intents.get(itemId);
  if (current === undefined) return `cites ${itemId}, which no intent change file holds`;
  const own = context.all.filter((one) => one.entry.itemId === itemId);
  const signed = own.some(
    (one) =>
      one.entry.changeKind !== ChangeKind.Retire &&
      one.entry.surfaceHash === current.hash &&
      one.signer.status !== "revoked",
  );
  if (!signed)
    return `cites ${itemId}, which is a draft, or was edited after it was signed, or its signer was revoked: only a signed intent change counts`;
  const retired = own.find(
    (one) => one.entry.changeKind === ChangeKind.Retire && one.signer.status !== "revoked",
  );
  if (retired !== undefined && context.at(retired) <= context.at(record))
    return `cites ${itemId}, which was retired before this signature`;
  return current;
}

const LABEL_PARTS: ReadonlySet<string> = new Set(["tags", "cohorts", "isInvariant", "security"]);

/**
 * A case becoming an invariant is a tightening no outcome can relax later: it needs no intent change when only its
 * labels moved and it is in every cohort it was in (a cohort it left is a change of who is covered).
 */
export function becomesInvariant(
  entry: ApprovalLedgerEntry,
  before: readonly VerifiedRecord[],
  moves: readonly string[] | undefined,
): boolean {
  const kept = entry.cohorts;
  return (
    entry.changeKind !== ChangeKind.Retire &&
    entry.isInvariant === true &&
    kept !== undefined &&
    moves !== undefined &&
    moves.every((name) => LABEL_PARTS.has(name)) &&
    before.every(
      (one) =>
        one.entry.isInvariant !== true &&
        (one.entry.cohorts ?? []).every((own) => kept.includes(own)),
    )
  );
}

/** What a record does, in words: it retires, changes parts, or changes parts nobody recorded. */
function whatOf(entry: ApprovalLedgerEntry, moves: readonly string[] | undefined): string {
  if (entry.changeKind === ChangeKind.Retire) return "retires it";
  if (moves === undefined)
    return "changes it (the parts of the earlier approval are not recorded, so it counts as semantic)";
  return `changes ${moves.join(", ")}`;
}

/** The record's own place in the ledger. */
export const whereOf = (
  record: VerifiedRecord,
): { itemId: string; recordId: string; batchId: string } => ({
  itemId: record.entry.itemId,
  recordId: record.entry.recordId,
  batchId: record.batch.batchId,
});

/** The finding of a record that rewrites or retires a guarded item over an invariant: no intent change covers one. */
function invariantFinding(
  record: VerifiedRecord,
  before: readonly VerifiedRecord[],
  what: string,
): LedgerFinding | undefined {
  const { entry } = record;
  if (!before.some((one) => one.entry.isInvariant === true) && entry.isInvariant !== true)
    return undefined;
  return ledgerFinding(
    LedgerCode.IntentCoversInvariant,
    `record ${entry.recordId} ${what} of ${entry.itemId}, which guards an invariant: no intent change covers an invariant`,
    whereOf(record),
  );
}

/**
 * The finding of an `invariant-retire` record (#1449, decision 119), or none when it holds: it is the one way an
 * invariant is retired, so it retires an item that guards one, says why, and names no intent change.
 */
export function invariantRetireFinding(
  record: VerifiedRecord,
  before: readonly VerifiedRecord[],
): LedgerFinding | undefined {
  const { entry } = record;
  const head = `record ${entry.recordId} retires ${entry.itemId} as an invariant`;
  if (!before.some((one) => one.entry.isInvariant === true))
    return ledgerFinding(
      LedgerCode.IntentRequired,
      `${head}, which guards none: an ordinary case is retired under an approved intent change`,
      whereOf(record),
    );
  if (entry.intentChangeId !== undefined)
    return ledgerFinding(
      LedgerCode.IntentCoversInvariant,
      `${head} under ${entry.intentChangeId}: no intent change covers an invariant`,
      whereOf(record),
    );
  if (entry.reason === undefined || entry.reason.trim() === "")
    return ledgerFinding(
      LedgerCode.IntentRequired,
      `${head} with no reason: retiring an invariant says why`,
      whereOf(record),
    );
  return undefined;
}

/** The intent change a record cites, or the finding of one that does not say it is a change of what is right under an intent change, whatever else it is called. */
function citedIdOf(record: VerifiedRecord, what: string): string | LedgerFinding {
  const { entry } = record;
  const labelled =
    entry.changeKind === ChangeKind.Semantic || entry.changeKind === ChangeKind.Retire;
  if (labelled && entry.intentChangeId !== undefined) return entry.intentChangeId;
  return ledgerFinding(
    LedgerCode.IntentRequired,
    `record ${entry.recordId} ${what} of ${entry.itemId} and is signed as ${entry.changeKind} with no intent change: a change of what is right is signed under an approved intent change, whatever it is called`,
    whereOf(record),
  );
}

/** The suite a `case:<suite>/<case>` or a `suite-policy:<suite>` belongs to. */
const suiteOf = (itemId: string): string | undefined => {
  if (itemId.startsWith("suite-policy:")) return itemId.slice("suite-policy:".length);
  if (!itemId.startsWith("case:")) return undefined;
  const name = itemId.slice("case:".length);
  return name.includes("/") ? name.slice(0, name.indexOf("/")) : undefined;
};

/** The nodes of the records an item had when the base signed it: what they recorded, else what the base's source says; none when one cannot be known. */
function baseNodesOf(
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
function activeCasesOf(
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

/** The finding of a record whose cited intent change is no approved item, or whose scope does not cover what the item was when the base signed it. */
function citedFinding(
  context: IntentCheckContext,
  record: VerifiedRecord,
  before: readonly VerifiedRecord[],
  what: string,
  itemId: string,
): LedgerFinding | undefined {
  const { entry } = record;
  const cited = citedOf(context, record, itemId);
  if (typeof cited === "string")
    return ledgerFinding(
      LedgerCode.IntentNotApproved,
      `record ${entry.recordId} ${cited}`,
      whereOf(record),
    );
  const base = before.flatMap((one) => one.entry.cohorts ?? [ALL_COHORT]);
  const suite = suiteOf(entry.itemId);
  const target: IntentTarget = {
    itemId: entry.itemId,
    cohorts: base,
    nodes: baseNodesOf(context, entry.itemId, before),
    ...(suite !== undefined && entry.itemId.startsWith("suite-policy:")
      ? { suiteCaseIds: activeCasesOf(context, record, suite) }
      : {}),
  };
  const why = whyIntentDoesNotCover(cited.intent, target);
  if (why === undefined) return undefined;
  return ledgerFinding(
    LedgerCode.IntentScope,
    `record ${entry.recordId} ${what} of ${entry.itemId} under ${itemId}, whose scope ${why}`,
    whereOf(record),
  );
}

/** The finding for one record that rewrites or retires a guarded item, or none when it holds. */
export function guardedFinding(
  context: IntentCheckContext,
  record: VerifiedRecord,
  before: readonly VerifiedRecord[],
  moves: readonly string[] | undefined,
): LedgerFinding | undefined {
  if (becomesInvariant(record.entry, before, moves)) return undefined;
  const what = whatOf(record.entry, moves);
  const invariant = invariantFinding(record, before, what);
  if (invariant !== undefined) return invariant;
  const cited = citedIdOf(record, what);
  return typeof cited === "string" ? citedFinding(context, record, before, what, cited) : cited;
}
