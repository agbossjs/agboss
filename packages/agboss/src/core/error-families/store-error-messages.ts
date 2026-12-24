import type { VariantSpec } from "./family.js";
import type { StoreOutcomeSource } from "../../infrastructure/store-call-timeout.js";

/** The sentences of the `StoreError` variants made of their facts: a store, a call, a record's name — never a stored value. */

/** What `StoreError.OutcomeUnknown` says: the call went out and the caller never heard. */
export const outcomeUnknownMessageOf = (
  facts: Partial<{
    readonly store: string;
    readonly operation: string;
    readonly source: StoreOutcomeSource;
  }>,
): string =>
  facts.store === undefined || facts.operation === undefined || facts.source === undefined
    ? "the store did not say whether the write took effect"
    : `${facts.store}.${facts.operation} failed after it was sent (${facts.source}): its outcome is unknown — it may have taken effect`;

/** What `StoreError.CallTimeout` says: the call was not answered within its limit. */
export const callTimeoutMessageOf = (
  facts: Partial<{
    readonly store: string;
    readonly operation: string;
    readonly source: StoreOutcomeSource;
    readonly timeout: number;
  }>,
): string =>
  facts.store === undefined ||
  facts.operation === undefined ||
  facts.source === undefined ||
  facts.timeout === undefined
    ? "a store call ran past its timeout"
    : `${facts.store}.${facts.operation} did not answer within ${String(facts.timeout)} ms (${facts.source}): its outcome is unknown — it may have taken effect`;

/** What `StoreError.Unavailable` says: nothing changed, and another try may pass. */
export const unavailableMessageOf = (
  facts: Partial<{
    readonly store: string;
    readonly operation: string;
    readonly source: StoreOutcomeSource;
  }>,
): string =>
  facts.store === undefined || facts.operation === undefined || facts.source === undefined
    ? "a store call changed nothing: it can be tried again"
    : `${facts.store}.${facts.operation} failed (${facts.source}) and changed nothing: it can be tried again`;

/** What `StoreError.UnreadableRecord` says: the record, its ids and the failing fields — never a value. */
export const unreadableRecordMessageOf = (
  facts: Partial<{
    readonly record: string;
    readonly ids: string;
    readonly fields: string;
    readonly isNotJson: boolean;
    readonly isInvalidDate: boolean;
  }>,
): string => {
  if (facts.record === undefined) return "a stored record cannot be read";
  if (facts.isInvalidDate === true)
    return `an Invalid Date was given for ${facts.fields ?? "a time"} of a ${facts.record}: nothing was written (the fields name no stored row; check the clock or the time that was passed)`;
  const why =
    facts.isNotJson === true
      ? "the text is not valid JSON"
      : `the field(s) ${facts.fields ?? ""} missing or not what the framework wrote`;
  const ids = facts.ids === undefined || facts.ids === "" ? "" : ` (${facts.ids})`;
  return `a stored ${facts.record} is not readable${ids}: ${why}`;
};

/** What `StoreError.LedgerEntryInvalid` says: the save added nothing. */
export const ledgerEntryInvalidMessageOf = (
  facts: Partial<{ readonly index: number; readonly reason: string }>,
): string =>
  facts.index === undefined || facts.reason === undefined
    ? "the ledger entry is not valid"
    : `the ledger was handed no ledger entry at index ${String(facts.index)}: ${facts.reason} — the save added nothing; save only LedgerEntry values (an id, a madeAt Date, a costUsd in Usd)`;

/** What `StoreError.LedgerCutoffInvalid` says: nothing was pruned. */
export const ledgerCutoffInvalidMessageOf = (
  facts: Partial<{ readonly reason: string }>,
): string =>
  facts.reason === undefined
    ? "the ledger's cutoff is not valid"
    : `the ledger was handed no valid Date as its prune's cutoff: ${facts.reason} — nothing was pruned and the pruning mark stays where it was; prune with a valid Date`;

/** What `StoreError.LedgerEntryExpired` says: counting the entries again could count them twice. */
export const ledgerEntryExpiredMessageOf = (
  facts: Partial<{ readonly ledgerIds: readonly string[]; readonly prunedBefore: Date }>,
): string =>
  facts.ledgerIds === undefined || facts.prunedBefore === undefined
    ? "the ledger entry is past its retention"
    : `the ledger may have pruned the entries ${facts.ledgerIds.join(", ")}: made before its pruning mark ${facts.prunedBefore.toISOString()} and not held, counting them again could count them twice — the save added nothing; keep entries longer with @Application({ retention: { costLedgerEntries } })`;

/** What `StoreError.PayloadTooLarge` says: the codec and the bound — never the payload. */
export const payloadTooLargeMessageOf = (
  facts: Partial<{ readonly codec: string; readonly maxDecompressedBytes: number }>,
): string =>
  `a compressed payload would expand past ${String(facts.maxDecompressedBytes ?? "its limit of")} bytes (codec ${facts.codec ?? "unknown"}): refused`;

/** What `StoreError.UnknownCompressionCodec` says: the codec id, and where to list a decoder for it. */
export const unknownCompressionCodecMessageOf = (
  facts: Partial<{ readonly codec: string }>,
): string =>
  `a stored payload names the compression codec "${facts.codec ?? "?"}", which this application has no decoder for — list it in @DatabaseStorage({ additionalDecoders })`;

/** What each variant of `StoreError` says: its sentence, or the one made of its facts. */
export const STORE_ERROR_VARIANTS = {
  OutcomeUnknown: [outcomeUnknownMessageOf],
  CallTimeout: [callTimeoutMessageOf],
  Unavailable: [unavailableMessageOf],
  UnreadableRecord: [unreadableRecordMessageOf, undefined, { hidden: ["ids"] }],
  Mismatch: ["the store does not match what the application declares"],
  LiveLeases: ["the store holds live leases"],
  SchemaMissing: ["the store has no schema"],
  SchemaTooNew: ["the store's schema is newer than this version"],
  MigrationChanged: ["an applied migration changed"],
  SettingsInvalid: ["the store's settings are not valid"],
  DeploymentUnsupported: ["the store's deployment is not supported"],
  DurabilityInsufficient: ["the store does not make writes durable enough"],
  CollationInvalid: ["the store's collation is not the one required"],
  LedgerMarkMissing: ["a ledger entry has no mark"],
  LeaseKeyConflict: ["a lease key is held under another scope"],
  ObjectStorage: ["an object storage call failed"],
  LedgerCutoffInvalid: [ledgerCutoffInvalidMessageOf],
  LedgerEntryExpired: [ledgerEntryExpiredMessageOf],
  LedgerEntryInvalid: [ledgerEntryInvalidMessageOf],
  ClusterLeaseBehind: ["the cluster's lease is behind the database's lease row"],
  LockTimeout: ["the store's lock stayed held by another process past the wait"],
  PayloadTooLarge: [payloadTooLargeMessageOf],
  UnknownCompressionCodec: [unknownCompressionCodecMessageOf],
  DatabaseAuthFailed: ["the cloud login of a database gave no credential"],
  CredentialsUnavailable: ["the store could not get the credentials it signs with"],
} satisfies Readonly<Record<string, VariantSpec>>;
