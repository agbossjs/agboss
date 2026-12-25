import type { PauseActor } from "../channels/pause-contexts.js";
import type { UnknownEffect } from "../flow/runtime/compensation/unknown-effects.js";
import type { OnHoldLift } from "../flow/runtime/compensation/unknown-effects-text.js";
import type { HoldReason } from "../infrastructure/execution-hold.js";
import type { Page, PageQuery } from "./page.js";
import type { TenantListArgs } from "./tenant-args.js";

/**
 * What `app.listHeld`, `app.liftHold` and `app.cancelHeld` take and give (#1458, ADR-0040): the executions the
 * framework holds, found together by reason and build and lifted or cancelled together. Ids and reasons only,
 * never a value of a run.
 */

/** Which held executions a call is about: all of them, or those that match every field given. */
export interface HeldSelection {
  /** One held execution, by its root execution id. */
  readonly executionId?: string | undefined;
  /** One held execution, by its thread. */
  readonly threadId?: string | undefined;
  /** Those held for this reason. */
  readonly reason?: HoldReason | undefined;
  /** Those held by this build (`configHash` in 0.1.2): what a rollback lifts in one call. */
  readonly heldByBuildId?: string | undefined;
}

/** `app.listHeld({ … })`: the selection and a page. */
export interface ListHeldQuery extends HeldSelection, PageQuery {}

/** One held execution as `app.listHeld` shows it. */
export interface HeldExecution {
  readonly executionId: string;
  readonly tenantId: string;
  /** Its thread; absent when its record is gone. */
  readonly threadId?: string | undefined;
  readonly reason: HoldReason;
  /**
   * What the framework saw, in one line of names and numbers, for a hold of `HoldReason.TakeoverLimit` or `HoldReason.TakeoverCeiling`: the
   * step (or the undo) its process died in, and how often. Absent for the other reasons, and once a lift began.
   */
  readonly detail?: string | undefined;
  /** The word a newer build recorded, when this one does not know it (`HoldReason.Unrecognised`). */
  readonly recordedReason?: string | undefined;
  readonly heldByBuildId?: string | undefined;
  /**
   * What nobody can tell the outcome of, for `HoldReason.EffectOutcomeUnknown`. One with a `callId` is an outbound call
   * (#1843): settle it (`app.settleOutboundCall`), and the hold ends by itself once none is left. One without is an action
   * (#1850): look where its effect would be, undo it by hand if it is there, then lift the hold. Names and ids only; absent
   * for every other reason, and when each call ended meanwhile.
   */
  readonly unknownEffects?: readonly UnknownEffect[] | undefined;
  /**
   * What the execution does when the hold is lifted, for `HoldReason.EffectOutcomeUnknown`: it `"continues"` from the step it
   * was held at, or it `"ends"`, since it was cancelled or its undo is under way.
   */
  readonly onLift?: OnHoldLift | undefined;
  /** When the framework froze it. */
  readonly heldAt: Date;
  /** When a lift began and has not finished (a lift that died half way is finished by calling it again); absent otherwise. */
  readonly liftAt?: Date | undefined;
  /** How many times a hold was raised on its tree. */
  readonly holdEpoch: number;
}

/** What a bulk call (`app.liftHold`, `app.cancelHeld`) does besides selecting. */
export interface HeldCommand extends HeldSelection {
  /** Reports what the call would change and changes nothing. */
  readonly dryRun?: boolean | undefined;
  /** The operator, as the thread's status history names them. */
  readonly ownerId?: string | undefined;
  /** The audited operator (#1624): named in the status history instead of `ownerId`, under #1471's actor guard; a cancel of a held thread then reaches it whatever its owner. */
  readonly actor?: PauseActor | undefined;
  /** Why, as the status history keeps it (free text, masked by the workflow's PII policy where a thread is touched). */
  readonly operatorReason?: string | undefined;
  /** The most executions one call changes (1 to 1000, default 100): call again for the rest. */
  readonly limit?: number | undefined;
}

/** How one held execution ended up in a bulk call. */
export enum HeldChangeOutcome {
  /** Its hold was lifted: it continues from the step it was held at, once. */
  Lifted = "lifted",
  /** Its undo ran and it ended cancelled. */
  Cancelled = "cancelled",
  /** A dry run: it would be changed. */
  Would = "would",
  /** Its hold was already gone, or it ended. */
  Gone = "gone",
  /** The change failed and nothing of it is half done (`ExecutionError.HoldUndoBlocked` for a cancel that could not undo): the hold stands. */
  Failed = "failed",
}

/** One execution of a bulk call. */
export interface HeldChange {
  readonly executionId: string;
  readonly tenantId: string;
  readonly threadId?: string | undefined;
  readonly outcome: HeldChangeOutcome;
  /** The error code of a failed one (never a message with a value). */
  readonly code?: string | undefined;
}

/** What a bulk call did. */
export interface HeldChangeOutput {
  readonly dryRun: boolean;
  /** How many held executions matched (up to the call's `limit`). */
  readonly matched: number;
  /** How many were changed (or would be, in a dry run). */
  readonly changed: number;
  /** Whether more matched than the call's `limit` allowed: call again. */
  readonly hasMore: boolean;
  readonly items: readonly HeldChange[];
}

/** The three commands over the held executions: `App` has them as its own. */
export interface HoldCommands<TApp> {
  /**
   * The executions the framework holds (#1458, ADR-0040) — it could not continue them safely: a checkpoint no
   * key opens, a required input without a value, a restored value that no longer fits its DTO — a page at a
   * time, in the order of `(tenantId, executionId)`, by `reason` and `heldByBuildId` (or one `executionId` /
   * `threadId`), from the `cursor` of the page before. Each shows why and when it was held and whether a lift
   * began; never a value of the run. An application that declares a `tenantContext` needs `{ tenantId }` or
   * `{ allTenants: true }`, else it rejects with `ValidationError.TenantRequired`.
   */
  listHeld(...query: TenantListArgs<TApp, ListHeldQuery>): Promise<Page<HeldExecution>>;
  /**
   * Lifts the framework's hold of every selected execution once its cause is fixed (a rollback, the restored
   * `previousPiiSecret`, a build that fits): per tree, crash-safe — `lift_at` is latched first, every open pause's
   * deadline, reminder and total wait is moved later by the time the tree was held (clamped to the run's and a
   * quorum's deadline, a pause that expired before the hold is not revived), then the hold is cleared; a lift that
   * died half way is finished by calling it again, shifting nothing twice. The tree then continues from the step
   * it was held at, once, by its holder (the recovery sweep, the answered-pause wake). Clears `frameworkHold` only:
   * an operator's `app.pause` set beside it keeps the tree frozen until `app.unpause`. With `dryRun` nothing is
   * changed. At most `limit` (1 to 1000, default 100) per call: `hasMore` says to call again.
   */
  liftHold(...command: TenantListArgs<TApp, HeldCommand>): Promise<HeldChangeOutput>;
  /**
   * Cancels every selected held execution: each runs its open undo entries now, then ends cancelled (as
   * `app.cancel`). One whose undo is blocked — its checkpoint cannot be unsealed (#1401) or an undo step does not
   * fit the running build — fails closed (`ExecutionError.HoldUndoBlocked`, its code in the result), its hold and
   * checkpoint untouched; `app.stop` overrides the hold when the key is lost for good.
   */
  cancelHeld(...command: TenantListArgs<TApp, HeldCommand>): Promise<HeldChangeOutput>;
}
