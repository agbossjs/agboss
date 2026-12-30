import type { ErrorRecord } from "../../core/error-record.js";
import type { StepRecord } from "../context/execution-context.js";
import type { ActionCallRecord } from "./action-calls.js";

/**
 * The calls an execution made to an `@A2AAgent` (#1586): one record per `execute`, `send`, `reply`,
 * `getTask`, `cancel` and `agentCard` of a step's code, in the order they ended — what was asked and what
 * the agent gave. `outboundCalls` keeps only the accepted send (the task id); the record keeps the settled
 * answer, so a shadow replay (#1477) answers the call. Masked like the rest of the record.
 */

/** Which method of the client was called. */
export enum A2ACallOperation {
  Execute = "execute",
  Send = "send",
  Reply = "reply",
  GetTask = "getTask",
  Cancel = "cancel",
  AgentCard = "agentCard",
}

/** How the call ended. */
export enum A2ACallStatus {
  Succeeded = "succeeded",
  Failed = "failed",
}

/** One call to an A2A agent, as plain data. */
export interface A2ACallRecord {
  /** The step whose code made the call (an agent's tool call has its `callId`). */
  readonly step: StepRecord;
  /** The `@A2AAgent`'s declared name. */
  readonly agent: string;
  readonly operation: A2ACallOperation;
  readonly taskId?: string;
  readonly key?: string;
  /** The conversation the call named (`A2AClientCall.contextId`); absent when it named none. */
  readonly contextId?: string;
  /**
   * What the call was given: `execute` the input, `send` the message, `reply` `{ taskId, answer }`,
   * `getTask` and `cancel` `{ taskId }`, `agentCard` `{}`.
   */
  readonly input: unknown;
  /** The output (`execute`), task result, task or agent card; absent when the call failed. */
  readonly output?: unknown;
  readonly status: A2ACallStatus;
  readonly error?: ErrorRecord;
  readonly startedAt: string;
  readonly endedAt: string;
}

/**
 * Where a step's calls are recorded when they end (#1586), on its frame's services: an action's visit, and a call its
 * code made to an `@A2AAgent` (an action's, an agent's tool's, a router's). Absent where no step is (a unit runner): not recorded.
 */
export interface CallRecorders {
  readonly recordActionCall?: (record: ActionCallRecord) => void;
  readonly recordA2ACall?: (record: A2ACallRecord) => void;
  /** What the step recorded so far (#1609): a pause keeps it with its interrupt (`pause-calls.ts`). */
  readonly a2aCallsMade?: () => readonly A2ACallRecord[];
}
