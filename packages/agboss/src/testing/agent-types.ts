import type { ExecutionStreamEvent } from "../run/types.js";
import type { TenantValues } from "../flow/context/context-values.js";
import type { JudgeVerdictRecord, GuardrailDecisionRecord } from "../flow/runtime/step-records.js";
import type { ToolCallRecord } from "../flow/runtime/tool-calls.js";
import type { RagCallRecord } from "../flow/runtime/rag-calls.js";
import type { TestRunOptions } from "./slices.js";
import type { UnitRun } from "./units/unit-types.js";

/**
 * What a test agent is called with and gives (#995): the input a test writes, the options of one
 * call, the run it gets back and the rendering of its prompt.
 */

/** One earlier turn of the thread the agent remembers: what it was asked and what it answered. */
export interface AgentHistoryTurn {
  readonly input: string;
  readonly reply: string;
}

/** What one call of a test agent takes besides its input. */
export interface AgentCallOptions extends TestRunOptions {
  /** The execution-context values of the call (`ContextValues` of the application's `ExecutionContext`). */
  readonly execution?: Readonly<Record<string, unknown>> | undefined;
  /** The thread's earlier turns the agent remembers, oldest first; none by default. */
  readonly history?: readonly AgentHistoryTurn[];
  /** Who the thread belongs to: `executionContext.ownerId`. */
  readonly ownerId?: string | undefined;
  /** Receives the answer's text as it streams, and the tool calls, as `onStream` of `app.execute` does. */
  readonly onStream?: (event: ExecutionStreamEvent) => void;
}

/**
 * The input of a call: the message as the model reads it (a string), or the agent's declared `input`
 * fields as plain values — each the DTO's data, never a tracked instance — which the framework
 * renders into the message as it does in the flow.
 */
export type AgentInput = string | Readonly<Record<string, unknown>>;

/** What one call of a test agent gives: its reply, and what the visit decided on the way. */
export interface AgentRun extends UnitRun<string> {
  /** The answer through its `output` (its DTO, as data); `undefined` for a text agent. */
  readonly answer: unknown;
  /** Which class of a `oneOf(…)` the answer is; `undefined` otherwise. */
  readonly variant: string | undefined;
  /** The tool calls of the visit, in call order. */
  readonly toolCalls: readonly ToolCallRecord[];
  /** The searches of its knowledge bases in the visit, in the order they ran (#887). */
  readonly retrievals: readonly RagCallRecord[];
  /** What each judge decided of each reply, retries included. */
  readonly judgeVerdicts: readonly JudgeVerdictRecord[];
  /** What each guardrail decided of what the model read or answered. */
  readonly guardrailDecisions: readonly GuardrailDecisionRecord[];
}

/** What `renderPrompt(input)` gives: the two texts a model turn is made of, before the first model call. */
export interface RenderedPrompt {
  /** The agent's instructions: its prompt template rendered with its variables. */
  readonly instructions: string;
  /** The input message of its first turn. */
  readonly message: string;
}

/** One agent of the app on its own: an input in, its reply out. */
export interface AgentSlice {
  replyWith(
    input: AgentInput,
    tenant: TenantValues | undefined,
    options: AgentCallOptions,
  ): Promise<AgentRun>;
  /** What its model would read for an input — its instructions and the input message — with no model call. */
  renderPrompt(input: AgentInput, tenant: TenantValues | undefined): RenderedPrompt;
}
