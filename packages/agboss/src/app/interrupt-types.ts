import type { PauseActor } from "../channels/pause-contexts.js";
import type { ExecutionOutput } from "./execution-output.js";
import type { CallOptions } from "./types.js";

/**
 * How an operator's `app.stop` / `app.pause` reaches the step that is running (#1341b): after the
 * step in flight, or at once.
 */
export enum InterruptMode {
  /** The step in flight finishes and commits; no new step starts. The default. */
  AfterStep = "after-step",
  /**
   * The step in flight is aborted (`executionContext.signal`, then `executionContext.onInterrupted`
   * callbacks, awaited) and every new write of the tree is fenced at once.
   */
  Immediate = "immediate",
}

/** Why a step was interrupted: what an `executionContext.onInterrupted` callback is told. */
export enum InterruptReason {
  /** `app.pause` froze the execution. */
  Paused = "paused",
  /** `app.stop` halted it where it stood: nothing is undone. */
  Stopped = "stopped",
  /** `app.cancel` aborted it: what it had undoable is undone. */
  Cancelled = "cancelled",
  /** The step ran out of its time. */
  TimedOut = "timed-out",
  /** Another instance took the tree's lease: this one is no longer its holder. */
  HandedOver = "handed-over",
  /**
   * Its join dropped this branch: a sibling failed, a quorum or race was decided, or the join's
   * deadline passed. Execution-level reasons (`Paused`, `Stopped`, `Cancelled`, `HandedOver`) and
   * the step's own `TimedOut` take precedence if both occurred concurrently.
   */
  Dropped = "dropped",
}

/** `app.stop(threadId, { … })`: the thread's tenant, the caller's owner, why and how fast. */
export interface StopOptions {
  readonly tenantId?: string | undefined;
  /** The caller's owner: a key's text (#589). */
  readonly ownerId?: string | undefined;
  /** The audited operator (#1624): who the status history names, under #1471's actor guard. */
  readonly actor?: PauseActor | undefined;
  /** The operator's override of the owner check: needs `actor`, excludes `ownerId` (`validation.dto-invalid` otherwise). */
  readonly anyOwner?: boolean | undefined;
  /**
   * Why the thread is stopped: kept in its status history and given to `onExecutionStop` and the
   * stopped output. Free text, never a key.
   */
  readonly reason?: string | undefined;
  /** How the step in flight is treated; default `InterruptMode.AfterStep`. */
  readonly mode?: InterruptMode | undefined;
}

/** Where a stop request stands (#1341b). */
export enum StopRequestState {
  /** The thread's execution halted before the call returned (a rest, an execution not running). */
  Stopped = "stopped",
  /** The stop is durable and the holder is winding down: the execution call resolves `Stopped`. */
  Stopping = "stopping",
  /** There is nothing to stop: no running or paused execution, or one already ended. */
  NotRunning = "not-running",
}

/** What `app.stop(thread)` did. */
export interface StopOutput {
  readonly state: StopRequestState;
}

/** `app.pause(threadId, { … })`: the thread's tenant, the caller's owner, why and how fast (#1341c). */
export interface PauseExecutionOptions {
  readonly tenantId?: string | undefined;
  /** The caller's owner: a key's text (#589). */
  readonly ownerId?: string | undefined;
  /** The audited operator (#1624): who the status history names, under #1471's actor guard. */
  readonly actor?: PauseActor | undefined;
  /** The operator's override of the owner check: needs `actor`, excludes `ownerId` (`validation.dto-invalid` otherwise). */
  readonly anyOwner?: boolean | undefined;
  /** Why the thread is paused: kept in its status history and told with its paused output. Free text, never a key. */
  readonly reason?: string | undefined;
  /** How the step in flight is treated; default `InterruptMode.AfterStep`. */
  readonly mode?: InterruptMode | undefined;
}

/** Where a pause request stands (#1341c). */
export enum PauseRequestState {
  /** The thread's execution is frozen before the call returned: it rested already (a business pause, or an earlier pause), or waits in the durable queue and never began. */
  Paused = "paused",
  /** The pause is durable and the holder is parking: its execution call resolves paused at the step boundary (or at once, `Immediate`). */
  Pausing = "pausing",
  /** There is nothing to pause: no running, resting or queued execution, or one already ended. */
  NotRunning = "not-running",
}

/** What `app.unpause` answers for a root that waits in the durable queue (#1890): it is queued again, a worker starts it in its turn. */
export interface QueuedUnpauseOutput {
  readonly status: "queued";
  readonly executionId: string;
  readonly threadId: string;
  readonly tenantId: string;
  /** When `app.enqueue` accepted the root: the pause cost it no place in the queue. */
  readonly queuedAt: Date;
}

/** What `app.unpause` resolves with: the continued execution's output, or, for a root that never began, that it is queued again. */
export type UnpauseOutput<TOutput = unknown> = ExecutionOutput<TOutput> | QueuedUnpauseOutput;

/** What `app.pause(thread)` did. */
export interface PauseOutput {
  readonly state: PauseRequestState;
}

/**
 * `app.unpause(threadId, { … })`: the thread's tenant, the caller's owner and why (#1341c); the call's
 * own `signal`, `onStream`, `configurable` and `includeRecord` are those of `app.resume`, for the pass it continues.
 */
export interface UnpauseExecutionOptions extends CallOptions {
  readonly tenantId?: string | undefined;
  /** The caller's owner: a key's text (#589). */
  readonly ownerId?: string | undefined;
  /** The audited operator (#1624): who the status history names, under #1471's actor guard. */
  readonly actor?: PauseActor | undefined;
  /** The operator's override of the owner check: needs `actor`, excludes `ownerId` (`validation.dto-invalid` otherwise). */
  readonly anyOwner?: boolean | undefined;
  /** Why the thread is unpaused: kept in its status history and told with `onExecutionResume`. */
  readonly reason?: string | undefined;
}
