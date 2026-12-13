/**
 * An operator's directive to a paused or running tree (#1529, `app.steer`): at most one pending on the
 * tree's fence row (`agboss_tree_fences.pending_steer`), beside its external pause and its framework hold
 * — never in a cluster's lease marks. It carries no actor: who steered is in the thread's status history
 * and the execution history, both under the actor write guard (#1471). The next matching `@Agent` model
 * call claims it under its own call key and reads it as a trusted `<system-reminder>`; a claim by the same
 * key again (the step replayed after a crash or a takeover) reads it again, any other key does not.
 */

/** The directive as the fence row keeps it: masked, sealed when the application seals, no actor. */
export interface PendingSteer {
  /** Its id: made by the application's `IdGenerator`, a key's text. */
  readonly steerId: string;
  /** The instruction through the workflow's PII policy: what a model reads when nothing seals it. */
  readonly maskedInstruction: string;
  /** The raw instruction, AES-256-GCM under the application's `piiSecret` (#1401); absent when nothing seals. */
  readonly sealedInstruction?: string | undefined;
  /** The `@Agent` it is for (its component name); absent: the next agent of the tree. */
  readonly targetAgent?: string | undefined;
  /** When it was recorded (ISO 8601, the application's `Clock`). */
  readonly createdAt: string;
  /** The call key of the model call that claimed it; absent while nobody has. */
  readonly claimKey?: string | undefined;
}

/** The status history row of a steer: the thread's status stays as it is, the actor is guarded (#1471). */
export interface SteerTransition {
  readonly tenantId: string;
  readonly threadId: string;
  /** Who steered: an actor's id, indexed and anonymised like every actor of the history. */
  readonly actor: string;
  /** What the row says of it: the steer's id, never the instruction. */
  readonly reason: string;
}

/** What `recordSteer` writes in one transaction. */
export interface SteerRecording {
  /** The new directive, unclaimed. */
  readonly steer: Omit<PendingSteer, "claimKey">;
  /** The owner the call names: an erasure of that owner blocks the steer like a start (#1471). */
  readonly ownerId?: string | undefined;
  readonly transition: SteerTransition;
}

/** What `recordSteer` replaced: a directive nobody had claimed yet, superseded by the new one; `undefined` otherwise. */
export interface SteerRecorded {
  readonly superseded: PendingSteer | undefined;
}

/** A claim of the pending directive: what it is, and whether this call claimed it first (not a replay). */
export interface SteerClaim {
  readonly steer: PendingSteer;
  readonly isFirst: boolean;
}
