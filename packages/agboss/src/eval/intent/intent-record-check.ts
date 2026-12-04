import {
  ChangeKind,
  ledgerFinding,
  LedgerCode,
  type ApprovalLedgerEntry,
  type LedgerFinding,
  type VerifiedRecord,
} from "../../trust/ledger.js";
import type { IntentCheckContext } from "./intent-check-types.js";
import { intentCovers } from "./intent-change.js";

/**
 * What the ledger's records that rewrite or retire a guarded item must hold to (#1449): the cited intent change is a
 * signed item that is not retired, and its scope covers what the case was when the base signed it.
 */

/** Whether the intent change the record cites was approved (at its current content, by a signer not revoked) and not retired before the record was signed; why not otherwise. */
function citedProblem(context: IntentCheckContext, record: VerifiedRecord): string | undefined {
  const itemId = record.entry.intentChangeId;
  if (itemId === undefined) return "names no intent change";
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
  return undefined;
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

/** The finding of a record that does not say it is a change of what is right under an intent change, whatever else it is called. */
function requiredFinding(record: VerifiedRecord, what: string): LedgerFinding | undefined {
  const { entry } = record;
  const labelled =
    entry.changeKind === ChangeKind.Semantic || entry.changeKind === ChangeKind.Retire;
  if (labelled && entry.intentChangeId !== undefined) return undefined;
  return ledgerFinding(
    LedgerCode.IntentRequired,
    `record ${entry.recordId} ${what} of ${entry.itemId} and is signed as ${entry.changeKind} with no intent change: a change of what is right is signed under an approved intent change, whatever it is called`,
    whereOf(record),
  );
}

/** The finding of a record whose cited intent change is no approved item, or whose scope does not cover the base cohorts. */
function citedFinding(
  context: IntentCheckContext,
  record: VerifiedRecord,
  before: readonly VerifiedRecord[],
  what: string,
): LedgerFinding | undefined {
  const { entry } = record;
  const problem = citedProblem(context, record);
  if (problem !== undefined)
    return ledgerFinding(
      LedgerCode.IntentNotApproved,
      `record ${entry.recordId} ${problem}`,
      whereOf(record),
    );
  const cited = context.input.intents.get(entry.intentChangeId ?? "");
  const base = before.flatMap((one) => one.entry.cohorts ?? ["*"]);
  if (cited === undefined || intentCovers(cited.intent, base)) return undefined;
  return ledgerFinding(
    LedgerCode.IntentScope,
    `record ${entry.recordId} ${what} of ${entry.itemId} under ${entry.intentChangeId ?? ""}, whose scope (${cited.intent.scope.cohorts.join(", ")}) does not cover the cohorts it had when it was approved (${[...new Set(base)].join(", ")})`,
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
  return (
    invariantFinding(record, before, what) ??
    requiredFinding(record, what) ??
    citedFinding(context, record, before, what)
  );
}
