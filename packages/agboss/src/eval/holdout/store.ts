/**
 * Where the hidden cases and the signed state live (#1468, decision 127), outside the working tree: the one interface a
 * built-in filesystem store (`filesystem-store.ts`) and an adapter for a bucket, an OCI registry or a private git tag implement.
 * Every method is a plain read or an atomic write; the trust is in the digests and the signatures checked on top.
 */
export interface HoldoutStore {
  /** The canonical text of the set whose digest is `digest`; undefined when the store has none. */
  readBundle(digest: string): Promise<string | undefined>;
  /** Keeps a set; `text` must be the text of `digest` (an immutable object: the same digest is never another content). */
  writeBundle(digest: string, text: string): Promise<void>;
  /** The signed chain: one record a line, in sequence; empty when none was written. */
  readChain(): Promise<string>;
  /** Appends one record as number `seq`, only if no record has that number: a loser of a race gets `conflict`. */
  appendChain(seq: number, line: string): Promise<void>;
}

/** Why a store call failed. */
export type HoldoutStoreFailure = "unavailable" | "conflict" | "corrupt";

/** A store call that failed: a reason and no text of the underlying error (a path or a message of a bucket is not a report). */
export class HoldoutStoreError extends Error {
  override name = "HoldoutStoreError";
  readonly code = "holdout.store-failed";
  readonly reason: HoldoutStoreFailure;
  constructor(options: { readonly reason: HoldoutStoreFailure; readonly cause?: unknown }) {
    super(`the holdout store failed (${options.reason})`, { cause: options.cause });
    this.reason = options.reason;
  }
}
