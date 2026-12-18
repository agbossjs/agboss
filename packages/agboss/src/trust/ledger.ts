import { canonicalJson, sha256Hex, SURFACE_FORMAT_VERSION, withoutKey } from "./canonical.js";
import type { RegisteredSigner } from "./registry.js";

/**
 * The approval ledger (#1467, ADR-0038): `eval/approvals.jsonl`, append-only, one signed batch per line —
 * one touch of a hardware key is one signature, over 1 or 800 items. `approved` is derived, never stored:
 * an item is approved when the head of its chain holds its current surface hash (`ledger-state`). The
 * batches are checked against the registry by `ledger-verify`.
 */

/** Why a change was signed. */
export enum ChangeKind {
  /** A rewrite of what the item is (a case, a judge's prompt): a signature and a reason. */
  Structural = "structural",
  /** A recalibrated judge's tightening of what it accepts. */
  Calibration = "calibration",
  /** A change of what is right: with an approved intent change (#1449). */
  Semantic = "semantic",
  /** `eval deprecate`: the item is retired on purpose. */
  Retire = "retire",
  /** `eval deprecate --invariant`: an invariant is retired on purpose, under no intent change (#1449). */
  InvariantRetire = "invariant-retire",
  /** A time-boxed loosening of a baseline metric: an active waiver (#864). */
  Waiver = "waiver",
  /** A suite or a judge was renamed (#1031): the old item is retired into `renamedTo`, signed in the batch that signs the new one. */
  Rename = "rename",
}

/** Whether a change retires the item, whichever way it was signed (a rename retires the old id). */
export const isRetirement = (kind: ChangeKind): boolean =>
  kind === ChangeKind.Retire || kind === ChangeKind.InvariantRetire || kind === ChangeKind.Rename;

/** One item signed in a batch. */
export interface ApprovalLedgerEntry {
  readonly recordId: string;
  readonly itemId: string;
  /** `case`, `suite-policy`, `judge`, `project-policy`, `baseline`, `intent-change`. */
  readonly itemKind: string;
  /** What the signature covers; for `retire` the last surface the item had. */
  readonly surfaceHash: string;
  /**
   * The second hash a signature of a `case`, a `suite-policy` or a `judge` covers: the digest of the item's TypeScript
   * source, computed statically so the gate of a pull request can check it with none of the pull request's code run. An
   * approval of those kinds without it is stale at once. The other kinds (`project-policy`, `intent-change`, a baseline's
   * waiver) are data already and have none.
   */
  readonly sourceDigest?: string;
  /** The records of this item this one replaces; only a head counts. */
  readonly previousRecordIds: readonly string[];
  readonly changeKind: ChangeKind;
  /** The digests of the surface's parts: lets a later reviewer see which part changed (an extension of the entry). */
  readonly parts?: Readonly<Record<string, string>>;
  readonly reason?: string;
  /** A semantic change or a retirement (#1449): the intent change (`intent-change:<workflow>/<id>`) it was signed under. */
  readonly intentChangeId?: string;
  /** The item guards an invariant when it was signed (#1449): an invariant is never rewritten under an intent change, and a later record cannot drop the flag. */
  readonly isInvariant?: boolean;
  /** A case's cohorts when it was signed (#1449): the base the scope of an intent change is checked against, so moving a case out of a cohort in the same change launders nothing. */
  readonly cohorts?: readonly string[];
  /** The nodes of a case or a suite policy when it was signed (#1589): the base `scope.nodes` of an intent change is checked against, so re-pointing a suite's target in the same change launders nothing. */
  readonly nodes?: readonly string[];
  /** A `rename`: the item id the old one became (#1031); the batch holds the new item's record, replacing nothing. */
  readonly renamedTo?: string;
  /** A waiver: the baseline metric before the loosening. */
  readonly preLooseningMetric?: unknown;
  readonly expiresAt?: string;
}

/** What a batch signature covers. */
export interface LedgerPayload {
  readonly batchId: string;
  readonly registryGenesisHash: string;
  /** The fingerprint of the approver key that signed. */
  readonly signer: string;
  readonly timestamp: string;
  readonly entries: readonly ApprovalLedgerEntry[];
}

/** One line of the ledger. */
export interface LedgerBatch extends LedgerPayload {
  readonly signature: string;
}

/** The canonical text a batch's signature covers (a batch's own `signature` left out). */
export const ledgerPayloadOf = (batch: LedgerPayload | LedgerBatch): string =>
  canonicalJson(withoutKey(batch, "signature"));

/**
 * What a cutoff names a batch by: the hash of its content and its signature, never its id. A key that left the
 * registry cannot sign another batch under a pre-cutoff id, nor rewrite a pre-cutoff line, and pass.
 */
export const batchFingerprintOf = (batch: LedgerBatch): string =>
  sha256Hex(`${ledgerPayloadOf(batch)}\n${batch.signature}`);

/** The id of a record: of its batch, item, both hashes, predecessors and kind — a forged id is caught by recomputing it. */
export const recordIdOf = (
  batchId: string,
  entry: Pick<
    ApprovalLedgerEntry,
    "itemId" | "surfaceHash" | "sourceDigest" | "previousRecordIds" | "changeKind"
  >,
): string =>
  `r-${sha256Hex(
    canonicalJson({
      batchId,
      itemId: entry.itemId,
      surfaceHash: entry.surfaceHash,
      // absent (canonicalJson leaves `undefined` out) for the kinds that have none: their ids are the ones they had
      sourceDigest: entry.sourceDigest,
      previousRecordIds: [...entry.previousRecordIds].sort(),
      changeKind: entry.changeKind,
    }),
  ).slice(0, 32)}`;

/** The surface hash the parts of an entry give (`surfaceOf`'s: the format version, the kind and the part digests). */
export const surfaceHashOf = (entry: Pick<ApprovalLedgerEntry, "itemKind" | "parts">): string =>
  sha256Hex(
    canonicalJson({ format: SURFACE_FORMAT_VERSION, kind: entry.itemKind, parts: entry.parts }),
  );

/** Stable codes of what a ledger check finds; the first five are the ones of the ticket. */
export enum LedgerCode {
  Stale = "eval.approval-stale",
  Orphaned = "eval.approval-orphaned",
  Unsigned = "eval.approval-unsigned",
  Forked = "eval.approval-forked",
  NotAppended = "eval.ledger-not-appended",
  Malformed = "eval.ledger-malformed",
  SignatureInvalid = "eval.approval-signature-invalid",
  UnknownSigner = "eval.approval-signer-unknown",
  WrongRole = "eval.approval-signer-role",
  WrongRegistry = "eval.approval-registry-mismatch",
  RecordId = "eval.approval-record-id",
  ChainBroken = "eval.approval-chain-broken",
  Retired = "eval.approval-signer-retired",
  SignatureLevel = "eval.approval-signature-level",
  Revoked = "eval.approval-signer-revoked",
  PartsMismatch = "eval.approval-parts-mismatch",
  /** A change of what is right (or a retirement) was signed with no intent change (#1449). */
  IntentRequired = "eval.intent-required",
  /** The intent change a record cites is no approved item (a draft, edited since, retired, or no file). */
  IntentNotApproved = "eval.intent-not-approved",
  /** The cited intent change's scope does not cover the base cohorts of the case. */
  IntentScope = "eval.intent-scope",
  /** An intent change names an invariant, or an invariant was rewritten, retired or stripped of its flag. */
  IntentCoversInvariant = "eval.intent-covers-invariant",
  /** A rename record that does not hold: no new item beside it, an invariant or a cohort lost, a hidden semantic change (#1031). */
  RenameInvalid = "eval.rename-invalid",
  /** An intent change file does not read. */
  IntentInvalid = "eval.intent-invalid",
  /** `supersedes` names no intent change of the workflow, or loops. */
  IntentChain = "eval.intent-chain",
  /** A signed intent change was signed again with other content: a later meaning is a new intent change that supersedes it. */
  IntentEdited = "eval.intent-edited",
  /** The cited intent change was signed after (or in the same batch as) the record that rewrites or retires an item under it (#1590). */
  IntentAfterRecord = "eval.intent-after-record",
}

/** One thing a check found. */
export interface LedgerFinding {
  readonly code: LedgerCode;
  readonly itemId?: string;
  readonly batchId?: string;
  readonly recordId?: string;
  readonly message: string;
  readonly severity: "error" | "warning";
}

export const ledgerFinding = (
  code: LedgerCode,
  message: string,
  where: { itemId?: string; batchId?: string; recordId?: string } = {},
  severity: "error" | "warning" = "error",
): LedgerFinding => ({ code, message: `[${code}] ${message}`, severity, ...where });

/** The signature level the policy requires. */
export type SigningMode = "hardware" | "ssh-key" | "none";

/** A record that passed verification. */
export interface VerifiedRecord {
  readonly entry: ApprovalLedgerEntry;
  readonly batch: LedgerBatch;
  /** The signer's state in the registry now: a revoked key's head is stale. */
  readonly signer: RegisteredSigner;
}

/** The ledger after its batches were verified. */
export interface VerifiedLedger {
  /** The batches that verified, in file order. */
  readonly batches: readonly LedgerBatch[];
  readonly records: ReadonlyMap<string, VerifiedRecord>;
  readonly findings: readonly LedgerFinding[];
}

const isBatch = (value: unknown): value is LedgerBatch => {
  const batch = value as Partial<LedgerBatch> | null;
  return (
    typeof batch?.batchId === "string" &&
    typeof batch.signature === "string" &&
    Array.isArray(batch.entries)
  );
};

/** Reads `approvals.jsonl`; a line that is not a batch is reported, never skipped. */
export function parseLedger(text: string): { batches: LedgerBatch[]; findings: LedgerFinding[] } {
  const batches: LedgerBatch[] = [];
  const findings: LedgerFinding[] = [];
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .forEach((line, at) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        // not JSON: `value` stays undefined, and the line is reported below as no batch
      }
      if (isBatch(value)) batches.push(value);
      else
        findings.push(
          ledgerFinding(
            LedgerCode.Malformed,
            `line ${String(at + 1)} of the ledger is not a batch record`,
          ),
        );
    });
  return { batches, findings };
}
