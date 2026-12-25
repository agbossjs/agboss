import type { PauseActor } from "../channels/pause-contexts.js";

/** `app.cancel(threadId, { tenantId, ownerId })`: the thread's tenant and the caller's owner. */
export interface CancelOptions {
  readonly tenantId?: string | undefined;
  /** The caller's owner: a key's text (#589). */
  readonly ownerId?: string | undefined;
  /** The audited operator (#1624): who the status history names, under #1471's actor guard. */
  readonly actor?: PauseActor | undefined;
  /** The operator's override of the owner check: needs `actor`, excludes `ownerId` (`validation.dto-invalid` otherwise). */
  readonly anyOwner?: boolean | undefined;
  /**
   * Why the thread was cancelled (#1341): kept in its status history (`getStatusHistory`) and
   * reported by the cancelled output and `onExecutionCancel`'s event. Free text, never a key.
   */
  readonly reason?: string | undefined;
}

/**
 * What `app.cancel(thread)` did: `cancelled` when this request ended a running or a paused run, whichever
 * instance carried it out. `false` when there was none, when the run ended otherwise first, and when another
 * instance carried the request out and an undo failed there: that run is recorded `failed`
 * (`ExecutionError.CompensationFailed`), not cancelled.
 */
export interface CancelOutput {
  readonly cancelled: boolean;
  /**
   * `true` when the call answered before a cancelled tree had ended: not settled yet — steps may still be in flight and
   * undoes still owed, and one of them may still fail, or the tree be held, with nobody left to reject to. So it is for a
   * tree that was running, here or on another instance, for a queued one a worker had just claimed, and for one at rest whose
   * end took longer than `executionLimits.compensationTimeout`, or is held for an outbound call whose outcome is unknown and
   * whose step has an undo (#1843). `false` when the tree was `cancelled` before the call
   * returned, and whenever `cancelled` is `false`. Do not count an effect as refunded while it is `true`: read
   * `app.getExecution` until the execution is over (`failed`: an undo failed), and `app.listHeld`.
   */
  readonly isUndoPending: boolean;
}
