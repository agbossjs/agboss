import {
  ChangeKind,
  isRetirement,
  ledgerFinding,
  LedgerCode,
  type LedgerFinding,
  type VerifiedLedger,
  type VerifiedRecord,
} from "../../trust/ledger.js";
import type { IntentCheckContext, IntentCheckInput } from "./intent-check-types.js";
import { intentFileFindings } from "./intent-file-check.js";
import { guardedFinding, invariantRetireFinding, whereOf } from "./intent-record-check.js";
import { renameRecordFinding } from "./intent-rename-check.js";
import { isIntentGuarded, semanticMovesOf } from "./intent-semantic.js";

export type { CurrentIntent, IntentCheckInput } from "./intent-check-types.js";

/**
 * What the project gate says of intent changes (#1449, #1453 decisions 27 and 40), from the verified ledger and the
 * intent change files as they are now. An agent cannot approve its own regression as "the task changed":
 *
 * - a rewrite of what is right (a part named in `intent-semantic`) or a retirement is signed under an intent
 *   change that is itself a signed item — its current surface has a verified record, it is not retired, and its
 *   scope covers the cohorts the case had when the base branch signed it (recorded in that signature, so moving the
 *   case out of a cohort in the same change gains nothing);
 * - the label on the signature does not matter: a semantic change signed as `structural` is found by the parts;
 * - an invariant is never rewritten, retired under an intent change or stripped of its flag, and no intent change
 *   names one; it is retired only by an `invariant-retire` record, which says why and names no intent change.
 */

const INTENT_KIND = "intent-change";

const idsOf = (records: readonly VerifiedRecord[]): string =>
  records.map((one) => one.entry.recordId).join(", ");

/** The records of the ledger in the order they were signed (batches in file order). */
function inOrder(ledger: VerifiedLedger): {
  readonly records: readonly VerifiedRecord[];
  readonly at: (record: VerifiedRecord) => number;
} {
  const index = new Map(ledger.batches.map((batch, at) => [batch.batchId, at]));
  const at = (record: VerifiedRecord): number => index.get(record.batch.batchId) ?? -1;
  return { records: [...ledger.records.values()].sort((a, b) => at(a) - at(b)), at };
}

/** A signed intent change is not edited: signing it again with other content would rewrite history under the same id. */
function editedFinding(
  record: VerifiedRecord,
  live: readonly VerifiedRecord[],
): LedgerFinding | undefined {
  const { entry } = record;
  if (entry.changeKind === ChangeKind.Retire) return undefined;
  if (live.every((one) => one.entry.surfaceHash === entry.surfaceHash)) return undefined;
  return ledgerFinding(
    LedgerCode.IntentEdited,
    `record ${entry.recordId} signs ${entry.itemId} again with other content than record ${idsOf(live)}: an intent change is not edited once signed — a later meaning is a new intent change that supersedes it`,
    whereOf(record),
  );
}

/** A guarded item signed again without the invariant flag its earlier approval had. */
function strippedFinding(
  record: VerifiedRecord,
  live: readonly VerifiedRecord[],
): LedgerFinding | undefined {
  const { entry } = record;
  const stripped =
    entry.changeKind !== ChangeKind.Retire &&
    live.some((one) => one.entry.isInvariant === true) &&
    entry.isInvariant !== true;
  if (!stripped) return undefined;
  return ledgerFinding(
    LedgerCode.IntentCoversInvariant,
    `record ${entry.recordId} signs ${entry.itemId} without the invariant flag record ${idsOf(live)} had: an invariant cannot be turned into an ordinary case`,
    whereOf(record),
  );
}

/** The semantic parts that moved from each of the records it replaces; unknown when one of them records no parts. */
function movesOf(
  record: VerifiedRecord,
  live: readonly VerifiedRecord[],
): readonly string[] | undefined {
  return live
    .map((one) => semanticMovesOf(record.entry.itemKind, one.entry.parts, record.entry.parts))
    .reduce<readonly string[] | undefined>(
      (all, one) => (all === undefined || one === undefined ? undefined : [...all, ...one]),
      [],
    );
}

/** The finding of one record against the records it replaces. */
function recordFinding(
  context: IntentCheckContext,
  record: VerifiedRecord,
): LedgerFinding | undefined {
  const { entry } = record;
  const before = entry.previousRecordIds.flatMap(
    (id) => context.input.ledger.records.get(id) ?? [],
  );
  const live = before.filter((one) => !isRetirement(one.entry.changeKind));
  if (entry.changeKind === ChangeKind.Rename) return renameRecordFinding(record, live);
  if (live.length === 0) return undefined;
  if (entry.changeKind === ChangeKind.InvariantRetire) return invariantRetireFinding(record, live);
  if (entry.itemKind === INTENT_KIND) return editedFinding(record, live);
  if (!isIntentGuarded(entry.itemKind)) return undefined;
  const stripped = strippedFinding(record, live);
  if (stripped !== undefined) return stripped;
  const moves = movesOf(record, live);
  if (entry.changeKind !== ChangeKind.Retire && moves?.length === 0) return undefined;
  return guardedFinding(context, record, live, moves);
}

/** Every finding of the intent rules over a verified ledger and the intent change files now. */
export function intentFindings(input: IntentCheckInput): readonly LedgerFinding[] {
  const { records, at } = inOrder(input.ledger);
  const context: IntentCheckContext = { input, at, all: records };
  return [
    ...records.flatMap((record) => recordFinding(context, record) ?? []),
    ...intentFileFindings(context),
  ];
}
