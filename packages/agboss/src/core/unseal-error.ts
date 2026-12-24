import { AGBossError, type AGBossErrorOptions } from "./errors.js";

/** Why a stored value could not be unsealed: never the value, never the key. */
export enum UnsealReason {
  /** The value is not sealed at all: it was not written by this version's sealing saver. */
  Plain = "plain",
  /** Neither the application's PII secret nor `previousPiiSecret` opens it: the key is lost or rotated out. */
  KeyLost = "key-lost",
  /** The envelope is not one this version wrote. */
  Malformed = "malformed",
}

/** What an operator reads of each reason: ids and causes only, never a value. */
const EXPLAINED: Readonly<Record<UnsealReason, string>> = {
  [UnsealReason.Plain]: "it was stored unsealed, and the application has a PII secret",
  [UnsealReason.KeyLost]: "the application's PII secret does not open it",
  [UnsealReason.Malformed]: "what is stored is damaged",
};

/** What a `CheckpointUnsealError` is made from: why, what was sealed, and the cause when there is one. */
export interface CheckpointUnsealErrorOptions extends AGBossErrorOptions {
  readonly reason: UnsealReason;
  /** What could not be unsealed, as the message names it; default: a checkpoint value. */
  readonly subject?: "a checkpoint value" | "an outbound call";
}

/**
 * A checkpoint value — or an outbound call's text (#1763) — could not be unsealed (#1401): the `piiSecret` it was sealed under is missing or
 * rotated out, or the value was never sealed. The resume fails closed — the checkpoint is not touched, its
 * tree is not forgotten (#1458 holds the execution so an operator can restore `previousPiiSecret`). An outbound call
 * whose row is damaged is one too (`Malformed`, the store's `store.unreadable-record` its cause): what it did is unknown,
 * so nothing may take its place.
 */
export class CheckpointUnsealError extends AGBossError {
  /** The class's code (the literal is on the instance, so `switch (error.code)` narrows). */
  static override readonly code: string = "checkpoint.unseal-failed";
  /** `"checkpoint.unseal-failed"`. */
  declare readonly code: "checkpoint.unseal-failed";
  /** Why: no key opens it, it was never sealed, or its envelope is not this version's. */
  readonly reason: UnsealReason;

  constructor(options: CheckpointUnsealErrorOptions) {
    const { reason, subject = "a checkpoint value", ...rest } = options;
    super(`${subject} could not be unsealed (${reason}): ${EXPLAINED[reason]}`, rest);
    this.reason = reason;
  }
}
