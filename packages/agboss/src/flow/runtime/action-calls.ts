import type { ErrorRecord } from "../../core/error-record.js";
import type { StepRecord } from "../context/execution-context.js";

/**
 * The `@Action` calls of an execution (#1586): one record per visit of an action, in the order the visits
 * ended — what the visit read, what it gave, how it ended. `result.record.actionCalls`, each child's
 * `actionCalls` and the kept history record hold them (masked like the rest of the record), so a
 * shadow replay (#1477) answers a child workflow's action, and a void one, by its arguments too.
 */

/** How one action's visit ended. */
export enum ActionCallStatus {
  /** `execute` returned and its result passed the action's `output` check. */
  Succeeded = "succeeded",
  /** `execute` threw, or its result failed the `output` check. */
  Failed = "failed",
  /** `execute` ran past its `timeout` (`StepError.ActionOutcomeUnknown`): its effect may have happened. */
  TimedOut = "timed-out",
}

/** One visit of an action, as plain data. */
export interface ActionCallRecord {
  /** The action's step: `component` is the action, `nodeId` and `visitNumber` the visit. */
  readonly step: StepRecord;
  /** The fields the visit read (`execute`'s argument), as plain JSON. */
  readonly input: Readonly<Record<string, unknown>>;
  /** The checked output the action gave; absent for a void action and for a visit that failed. */
  readonly output?: unknown;
  /** The class name of the chosen DTO when the action's `output` is `oneOf(...)`. */
  readonly variant?: string;
  readonly status: ActionCallStatus;
  /** Why it failed or timed out; absent otherwise. */
  readonly error?: ErrorRecord;
  /** When it started and ended (ISO 8601, the application's `Clock`). */
  readonly startedAt: string;
  readonly endedAt: string;
}
