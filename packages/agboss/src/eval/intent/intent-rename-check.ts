import {
  isRetirement,
  ledgerFinding,
  LedgerCode,
  type ApprovalLedgerEntry,
  type LedgerFinding,
  type VerifiedRecord,
} from "../../trust/ledger.js";
import { whereOf } from "./intent-record-check.js";
import { semanticMovesOf } from "./intent-semantic.js";

/** What a `rename` record of the ledger must hold to (#1031, decision 134). */

/** The kinds of item a rename moves: a suite's policy and its cases, a judge. */
const RENAMED_KINDS: ReadonlySet<string> = new Set(["case", "suite-policy", "judge"]);

const renameFinding = (record: VerifiedRecord, why: string): LedgerFinding =>
  ledgerFinding(
    LedgerCode.RenameInvalid,
    `record ${record.entry.recordId} renames ${record.entry.itemId}: ${why}`,
    whereOf(record),
  );

/** The new item's record in the batch of the rename: signed there, replacing nothing, not itself a retirement. */
function renamedRecordOf(record: VerifiedRecord, to: string): ApprovalLedgerEntry | undefined {
  return record.batch.entries.find(
    (one) =>
      one.itemId === to &&
      one.itemKind === record.entry.itemKind &&
      !isRetirement(one.changeKind) &&
      one.previousRecordIds.length === 0,
  );
}

/** Why a rename that moves what was signed (an invariant, the cohorts, a part that says what is right) is not one; none when it holds. */
export function renameMovedWhy(
  live: readonly Pick<ApprovalLedgerEntry, "isInvariant" | "cohorts" | "parts" | "nodes">[],
  renamed: Pick<
    ApprovalLedgerEntry,
    "itemId" | "itemKind" | "isInvariant" | "cohorts" | "parts" | "nodes"
  >,
): string | undefined {
  if (live.some((one) => one.isInvariant === true) && renamed.isInvariant !== true)
    return `${renamed.itemId} must keep the invariant flag the old item had`;
  const base = live.flatMap((one) => one.cohorts ?? []);
  // Stryker disable next-line ArrayDeclaration: equivalent: no cohort is named "Stryker was here", so a new item with no cohorts holds none of the old item's either way
  if (!base.every((cohort) => (renamed.cohorts ?? []).includes(cohort)))
    return `${renamed.itemId} must be in every cohort the old item was in`;
  const baseNodes = live.flatMap((one) => one.nodes ?? []);
  if (!baseNodes.every((node) => (renamed.nodes ?? []).includes(node)))
    return `${renamed.itemId} must run every node the old item did`;
  const moves = live
    .map((one) => semanticMovesOf(renamed.itemKind, one.parts, renamed.parts))
    .some((one) => one === undefined || one.length > 0);
  return moves
    ? `${renamed.itemId} differs from the old item in a part that says what is right, or the parts were not recorded: a rename changes a name only`
    : undefined;
}

/**
 * The finding of a `rename` record (#1031, decision 134), or none when it holds: it names the item it became, says why, and
 * its batch holds that item's own record, replacing nothing — so a case is never "renamed" away, nor onto one that exists; the
 * new item keeps the invariant flag and every cohort, and no part that says what is right moved with the name.
 */
export function renameRecordFinding(
  record: VerifiedRecord,
  live: readonly VerifiedRecord[],
): LedgerFinding | undefined {
  const { entry } = record;
  const to = entry.renamedTo;
  if (to === undefined || to === "" || to === entry.itemId)
    return renameFinding(record, "it names no other item it became");
  if (!RENAMED_KINDS.has(entry.itemKind))
    return renameFinding(record, `a ${entry.itemKind} is not renamed`);
  if (entry.reason === undefined || entry.reason.trim() === "")
    return renameFinding(record, "a rename says why");
  const renamed = renamedRecordOf(record, to);
  if (renamed === undefined)
    return renameFinding(record, `its batch holds no new record of ${to}, which replaces nothing`);
  const why = renameMovedWhy(
    live.map((one) => one.entry),
    renamed,
  );
  return why === undefined ? undefined : renameFinding(record, why);
}
