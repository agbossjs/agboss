/**
 * The one refusal of the holdout (#1468, decision 127): `eval.holdout-unavailable`, exit 8. Whatever the reason — a laptop, a pull
 * request, an unprotected ref, no store or credentials, a spent budget, a state or a reference that does not verify — the run is
 * refused and nothing is read or run; the reason is one of these words and never a value from the store.
 */
export enum HoldoutRefusal {
  /** Not a `release` or `schedule` gate on a protected non-PR ref of a trusted CI: nothing was read. */
  NotProtected = "not-protected",
  NoStore = "no-store",
  /** The store could not be read or written. */
  StoreFailed = "store-failed",
  /** The signed state, or the registry it is checked against, does not verify. */
  StateInvalid = "state-invalid",
  /** The reference pinned in git is not a digest-pinned reference, or names no set in force for the suite. */
  ReferenceInvalid = "reference-invalid",
  BudgetExhausted = "budget-exhausted",
  /** The set the store holds is not the one the reference and the custodian's signature name. */
  BundleInvalid = "bundle-invalid",
  /** No attester key of the registry signs the run. */
  NoAttester = "no-attester",
  /** Another run took the place in the chain more often than a retry allows. */
  Conflict = "conflict",
  /** A protected gate that asks for a recent hidden run (`holdoutMaxAge`) finds none within it. */
  Stale = "stale",
  /** The hidden cases could not be run: the budget of the query stays spent. */
  RunFailed = "run-failed",
  /** The suite records a cassette (a model cassette that is not replay-only): its hidden prompts and answers would be written to disk. */
  RecordsCassette = "records-cassette",
}

/** The code and the exit kind of the refusal (`eval-blocked`, exit 8). */
export const HOLDOUT_UNAVAILABLE = "eval.holdout-unavailable";

/** The holdout was refused. Its message is the code and the reason word, never a text that came from the store or a case. */
export class HoldoutUnavailableError extends Error {
  override name = "HoldoutUnavailableError";
  readonly code = HOLDOUT_UNAVAILABLE;
  readonly reason: HoldoutRefusal;
  constructor(options: { readonly reason: HoldoutRefusal; readonly cause?: unknown }) {
    super(`[${HOLDOUT_UNAVAILABLE}] the holdout is not available here (${options.reason})`, {
      cause: options.cause,
    });
    this.reason = options.reason;
  }
}
