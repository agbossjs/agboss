import type { ErrorVariant } from "./family.js";
import type { StoreErrorKind } from "./store-error-kind.js";

/** The variants of `StoreError` that carry facts, kept apart for the family file's length: `StoreError.<name>` names each. */

/** The ledger's cutoff is not valid. */
export type LedgerCutoffInvalid = ErrorVariant<
  StoreErrorKind.LedgerCutoffInvalid,
  "store.ledger-cutoff-invalid"
> & {
  /** What is wrong with the cutoff: `the cutoff is no valid Date: <what it got>`. */
  readonly reason: string;
};

/** The ledger entry is past its retention. */
export type LedgerEntryExpired = ErrorVariant<
  StoreErrorKind.LedgerEntryExpired,
  "store.ledger-entry-expired"
> & {
  /** The refused entries' `ledgerId`s. */
  readonly ledgerIds: readonly string[];
  /** The store's pruning mark when it refused them. */
  readonly prunedBefore: Date;
};

/** The ledger entry is not valid. */
export type LedgerEntryInvalid = ErrorVariant<
  StoreErrorKind.LedgerEntryInvalid,
  "store.ledger-entry-invalid"
> & {
  /** The entry's index in the save. */
  readonly index: number;
  /** What it lacks: `ledgerId`, `madeAt` or `costUsd`, and why. */
  readonly reason: string;
};

/** A compressed payload would expand past the codec's `maxDecompressedBytes` (#1661): refused fail-closed, never decompressed whole. */
export type PayloadTooLarge = ErrorVariant<
  StoreErrorKind.PayloadTooLarge,
  "store.payload-too-large"
> & {
  /** The codec that was reading it. */
  readonly codec: string;
  /** The limit, in bytes. */
  readonly maxDecompressedBytes: number;
};

/** A stored payload names a compression codec this application has no decoder for (#1661): list it in `additionalDecoders`. */
export type UnknownCompressionCodec = ErrorVariant<
  StoreErrorKind.UnknownCompressionCodec,
  "store.unknown-compression-codec"
> & {
  /** The codec id the payload names (the id is text the application wrote, never the payload). */
  readonly codec: string;
};

/** The store could not get the credentials it signs with (#1400). */
export type CredentialsUnavailable = ErrorVariant<
  StoreErrorKind.CredentialsUnavailable,
  "store.credentials-unavailable"
>;
