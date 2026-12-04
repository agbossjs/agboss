import { AGBossError } from "./errors.js";

/**
 * An erasure (#1471, ADR-0037) blocks the tenant, owner or thread this start is for: nothing was started or
 * written, and the start may be tried again once the erasure completes. Thrown by the claim of an execution id,
 * in the transaction that would keep it. No hand-over: the start is refused, not moved to another instance.
 */
export class ErasureInProgressError extends AGBossError {
  static override readonly code: string = "execution.erasure-in-progress";

  constructor() {
    super("an erasure blocks this start: nothing was started");
  }
}

/**
 * The stored result of an effect or an outbound call was erased (#1471): its key and mark stay, so it is
 * never run a second time, but its payload is gone and cannot be replayed. Raised before the fingerprint of a
 * replay is compared, which would read the payload.
 */
export class EffectErasedError extends AGBossError {
  static override readonly code: string = "idempotency.erased";

  constructor() {
    super(
      "the effect's stored result was erased: it is not run again, and there is no result to replay",
    );
  }
}

/**
 * An actor was anonymised in this tenant (a rewrite is on record) and this instance has no key to look an id up by
 * (neither `@DatabaseStorage({ anonymisationSecret })` nor `piiSecret` is set): a write that names an actor cannot be
 * checked against the rewrites, so it is refused — never written with a raw id that may belong to an erased person.
 */
export class ActorKeyMissingError extends AGBossError {
  static override readonly code: string = "erasure.actor-key-missing";

  constructor() {
    super(
      "an actor of this tenant was anonymised and this instance has no anonymisation key to check a write against it: name @DatabaseStorage({ anonymisationSecret }) or piiSecret",
    );
  }
}
