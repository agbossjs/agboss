import { AGBossError, type AGBossErrorOptions } from "./errors.js";

/**
 * An erasure (#1471, ADR-0037) blocks the tenant, owner or thread this start is for: nothing was started or
 * written, and the start may be tried again once the erasure completes. Thrown by the claim of an execution id,
 * in the transaction that would keep it. No hand-over: the start is refused, not moved to another instance.
 */
export class ErasureInProgressError extends AGBossError {
  static override readonly code = "execution.erasure-in-progress" as const;
  declare readonly code: typeof ErasureInProgressError.code;
  override name = "ErasureInProgressError";

  constructor(options: AGBossErrorOptions = {}) {
    super("an erasure blocks this start: nothing was started", options);
  }
}

/**
 * The stored result of an effect or an outbound call was erased (#1471): its key and mark stay, so it is
 * never run a second time, but its payload is gone and cannot be replayed. Raised before the fingerprint of a
 * replay is compared, which would read the payload.
 */
export class EffectErasedError extends AGBossError {
  static override readonly code = "idempotency.erased" as const;
  declare readonly code: typeof EffectErasedError.code;
  override name = "EffectErasedError";

  constructor(options: AGBossErrorOptions = {}) {
    super(
      "the effect's stored result was erased: it is not run again, and there is no result to replay",
      options,
    );
  }
}

/**
 * An actor was anonymised in this tenant under a key this instance does not hold any more (the `piiSecret` was
 * rotated away, or `anonymisationSecret` was named instead of it, without the old key kept as `previousPiiSecret`): a
 * write cannot be checked against that rewrite — a second pseudonym or the raw id would follow — so it is refused,
 * and so is a new actor request, until the key is back (fail closed, Decision 122).
 */
export class ActorKeyMismatchError extends AGBossError {
  static override readonly code = "erasure.actor-key-mismatch" as const;
  declare readonly code: typeof ActorKeyMismatchError.code;
  override name = "ActorKeyMismatchError";

  constructor(options: AGBossErrorOptions = {}) {
    super(
      "an actor of this tenant was anonymised under a key this instance does not hold: restore it (as previousPiiSecret) or re-key before writing or anonymising again",
      options,
    );
  }
}

/**
 * An actor was anonymised in this tenant (a rewrite is on record) and this instance has no key to look an id up by
 * (neither `@DatabaseStorage({ anonymisationSecret })` nor `piiSecret` is set): a write that names an actor cannot be
 * checked against the rewrites, so it is refused — never written with a raw id that may belong to an erased person.
 */
export class ActorKeyMissingError extends AGBossError {
  static override readonly code = "erasure.actor-key-missing" as const;
  declare readonly code: typeof ActorKeyMissingError.code;
  override name = "ActorKeyMissingError";

  constructor(options: AGBossErrorOptions = {}) {
    super(
      "an actor of this tenant was anonymised and this instance has no anonymisation key to check a write against it: name @DatabaseStorage({ anonymisationSecret }) or piiSecret",
      options,
    );
  }
}
