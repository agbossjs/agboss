import type { SteerOutcome } from "../../core/observability.js";
import type { ExecutionEvent } from "./execution-event.js";

/**
 * What an observer hears of an operator's directive (#1529, `app.steer`): its id, the agent it named and
 * what became of it — opaque and free of PII: never the instruction, never who gave it (the status history
 * and the execution history keep the actor, under the actor write guard).
 */

/** `onExecutionSteered`: one event per outcome of a directive, the root execution's identity on it. */
export interface ExecutionSteeredEvent extends ExecutionEvent {
  readonly steerId: string;
  readonly outcome: SteerOutcome;
  /** The `@Agent` it named; absent: the next agent of the tree. */
  readonly targetAgent?: string | undefined;
  /** The `@Agent` that read it (`Consumed`), and the execution it ran in — a child's id when a child's agent did. */
  readonly consumedBy?: string | undefined;
  readonly consumedByExecutionId?: string | undefined;
}

/** The hook of a directive (#1529): part of every `ExecutionObserver`. */
export interface SteerObserverHooks {
  /**
   * An operator's directive was recorded, superseded, read by an agent or missed its agent (#1529): once
   * per outcome, by the call that made it; a throw is only a warning.
   */
  onExecutionSteered?(event: ExecutionSteeredEvent): void | Promise<void>;
}
