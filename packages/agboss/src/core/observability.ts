import type { HoldReason } from "../infrastructure/execution-hold.js";
import { type Bytes, type Usd } from "../units/index.js";
import type { InterruptReason } from "../app/interrupt-types.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import type { CompensationRecord } from "../flow/compensation.js";
import type { GuardrailSide } from "../components/policy-decorators.js";
import type { ShownModelMessage } from "../models/messages.js";
import type { JudgeVerdict } from "../components/judge-decorators.js";
import type { CostReport, TokenUsage } from "../finops/usage.js";
import type { ExecutionEvent, NodeEvent } from "../flow/observers/execution-event.js";
import type { ComponentRecord } from "../flow/runtime/records.js";
import type { NodeValue } from "../flow/runtime/scope.js";
import type { PendingPause } from "../pause/index.js";
import type { RagRetrieval } from "../rag/types.js";

/**
 * The payloads observer hooks receive (`@Application({ observers })`, #261): one event object per
 * hook, plain data. Every execution event carries `executionId`, `parentExecutionId`,
 * `rootExecutionId`, `threadId`, `tenantId` and `workflow` (`ExecutionEvent`); a node event adds
 * the `step` it is about (`NodeEvent`). The full record of an execution is `result.record`.
 */

/** The start of a named part of a step (agent, router, knowledge base, guardrail, policy, action, channel). */
export interface StartEvent<I> extends NodeEvent {
  /** What starts: the agent, router or action (`step.component.name`), or the part inside it. */
  readonly name: string;
  readonly input: I;
}

/** The end of a named part of a step, with what it produced. */
export interface EndEvent<U> extends NodeEvent {
  readonly name: string;
  readonly output: U;
  /**
   * What the step spent, in USD: the sum of its own usage records, tallied when it ends (an agent, a model router). Absent
   * when the step has no usage records to say it (an action, a code router) — never `0` for "not known".
   */
  readonly costUsd?: number;
}

/** An agent starts: `input` is its input message (#270 Q51). */
export type AgentStartEvent = StartEvent<string>;
/** An agent answered: `output` is its value (and its class for a `oneOf`). */
export type AgentEndEvent = EndEvent<NodeValue>;

/** A router starts: `input` is its input message. */
export type RouterStartEvent = StartEvent<string>;

/** What a router decided: the route's node id and why. */
export interface RouterDecided {
  readonly route: string;
  readonly reason: string;
}

/** A router decided. */
export type RouterEndEvent = EndEvent<RouterDecided>;

/** A knowledge base (`@Rag`, context mode) is searched: `input` is the query. */
export type RagStartEvent = StartEvent<string>;
/** A knowledge base answered. */
export type RagEndEvent = EndEvent<RagRetrieval>;

/** A tool is called by an agent, with the model's (validated) arguments. */
export interface ToolStartEvent extends NodeEvent {
  /** The tool's name. */
  readonly tool: string;
  /** The agent that called it; absent for a standalone `@Tool` call through an `@McpEndpoint`. */
  readonly agent?: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/** A tool returned: `output` is the text the model sees. */
export interface ToolEndEvent extends NodeEvent {
  readonly tool: string;
  /** The agent that called it; absent for a standalone `@Tool` call through an `@McpEndpoint`. */
  readonly agent?: string;
  readonly output: string;
  /** Whether the result was cut at its `maxResultSize` (`output` then ends with the marker, #336). */
  readonly isResultTruncated: boolean;
}

/**
 * What a guardrail checks (#120): its side, the agent or router whose model it guards (its
 * `component`), and the text
 * — as that model reads it (masked by the element's PII policies), or the agent's answer.
 */
export interface GuardrailInput {
  readonly side: GuardrailSide;
  readonly component: ComponentRecord;
  readonly text: string;
  /** The files it checks with the text (#899 §9): what they are, never their bytes. */
  readonly files?: readonly FileSummary[];
}

/** A file a guardrail checks, as observers see it: its media type, name, size and digest. */
export interface FileSummary {
  readonly mediaType: string;
  readonly filename?: string;
  readonly sizeBytes: Bytes;
  readonly sha256: string;
}
export type GuardrailStartEvent = StartEvent<GuardrailInput>;

/** What a guardrail's model decided: P(yes) of its question, and whether that blocks. */
export interface GuardrailOutcome {
  readonly isBlocked: boolean;
  readonly probability: number;
}
/** A guardrail decided: `output` is its outcome (a blocked one then fails the execution). */
export type GuardrailEndEvent = EndEvent<GuardrailOutcome>;

/** An `@Action` starts with its input fields (tracked DTOs). */
export type ActionStartEvent = StartEvent<Readonly<Record<string, unknown>>>;
/** An action finished: `output` is what its `execute` returned. */
export type ActionEndEvent = EndEvent<unknown>;

/** An approval request goes out on a channel: `input` is the tool call's arguments. */
export type ChannelStartEvent = StartEvent<unknown>;
/** A channel answered: `output` is the raw decision, before the channel's adapter reads it. */
export type ChannelEndEvent = EndEvent<unknown>;

/** A model is called by an agent (`caller`) with the conversation so far. */
export interface ModelStartEvent extends NodeEvent {
  readonly model: string;
  /** The `@ModelProvider` the call goes to, by its `name`; `(none)` when no provider names the model. */
  readonly provider: string;
  readonly caller: string;
  /** The conversation so far, without the instructions: plain messages, files by their meta, never their bytes. */
  readonly messages: readonly ShownModelMessage[];
}

/** A model answered: its content, token usage and cost. */
export interface ModelEndEvent extends NodeEvent {
  readonly model: string;
  /** The `@ModelProvider` that served it (a fallback's, when one answered), by its `name`; `(none)` when none is named. */
  readonly provider: string;
  readonly caller: string;
  /** What the model said: its text. */
  readonly content: string;
  /** What the call used: input and output tokens, the cache's apart. */
  readonly usage: TokenUsage;
  /** What it cost, by its price (`0` for a free or unpriced model). */
  readonly costUsd: Usd;
}

/** Why an agent ran its model again inside one step: what the retry loop corrected. */
export enum AgentRetryReason {
  /** The answer did not parse or validate against the agent's output. */
  InvalidAnswer = "invalid-answer",
  /** The model called a tool with arguments that do not match its input. */
  InvalidToolInput = "invalid-tool-input",
  /** A judge rejected the answer, and the agent tries again with its feedback. */
  JudgeRejected = "judge-rejected",
}

/** An agent corrects itself: one iteration of its internal retry loop (`onAgentRetry`). */
export interface AgentRetryEvent extends NodeEvent {
  /** The agent's name. */
  readonly agent: string;
  readonly reason: AgentRetryReason;
  /** The attempt that just failed, from 1. */
  readonly attempt: number;
  /** How many attempts the agent may make in all. */
  readonly maxAttempts: number;
  /** What the model is told about the failure (masked like any observed text). */
  readonly feedback: string;
}

/** A judge evaluates an agent's reply (`input`). */
export interface JudgeStartEvent extends NodeEvent {
  /** The judge's name. */
  readonly judge: string;
  /** The agent whose reply it evaluates. */
  readonly agent: string;
  readonly input: unknown;
}

/** A judge's verdict. */
export interface JudgeEndEvent extends NodeEvent {
  readonly judge: string;
  readonly agent: string;
  readonly output: JudgeVerdict;
}

/**
 * An execution starts (`onExecutionStart`): at `app.execute`, or when a worker begins a root of `app.enqueue` — a resume does not
 * start it again. At least once: a worker that dies, or is given no answer by a store, between this hook and the root's first
 * checkpoint leaves the root to another, which tells the start again (#1609). Count by `executionId`, never by the calls.
 */
export type ExecutionStartEvent = ExecutionEvent;

/**
 * An execution ended at a finish (`onExecutionEnd`): once per execution, also when it finishes
 * after a resume — a pause is `onExecutionPause`, a failure `onExecutionError`, a stop
 * `onExecutionStop`, a cancel `onExecutionCancel`.
 */
export interface ExecutionEndEvent extends ExecutionEvent {
  /** The workflow finish it reached. */
  readonly finish: ComponentRecord;
  /** What the execution produced: the finish's value (`result.output`). */
  readonly output: unknown;
  /** What it cost, all its passes together. */
  readonly spend: CostReport;
}

/**
 * A finished root execution went past a soft limit of its workflow (#1550, `onExecutionSoftLimitExceeded`):
 * above `p99 × exceedP99Factor` of its start's rolling window, or above a `maxExpected*` ceiling. A mark,
 * never a failure: the execution finished as it did. Counts and names only — never a value of the execution.
 */
export interface ExecutionSoftLimitExceededEvent extends ExecutionEvent {
  /** The start it entered through. */
  readonly start: string;
  /** What went past: `duration` (active time, in ms), `output-tokens` or `usd`. */
  readonly dimension: "duration" | "output-tokens" | "usd";
  /** What it was held to: a rolling `p99` times its factor, or a `static` ceiling. */
  readonly basis: "p99" | "static";
  readonly observed: number;
  readonly threshold: number;
}

/**
 * An execution paused (`ExecutionStatus.Paused`) because nothing else of it can move: `pending` is
 * every pause it waits for (#267 S35) — fired again after a partial resume when others remain; a
 * `PauseRespondent.Delegate` pause comes without its `pauseId`.
 */
export interface ExecutionPauseEvent extends ExecutionEvent {
  readonly pending: readonly PendingPause[];
  /** An operator's `app.pause` froze it (#1341c): nothing but `app.unpause` moves it, an open pause included. */
  readonly isExternallyPaused: boolean;
  /** Why the operator paused it, when they said. */
  readonly reason?: string | undefined;
  /** The framework holds it (#1458): a stable `holdReason`, no payload; counted and logged. */
  readonly isHeld?: true;
  /** Why the framework holds it (only with `isHeld`). */
  readonly holdReason?: HoldReason;
}

/** What happened to an operator's directive (#1529, `onExecutionSteered`). */
export enum SteerOutcome {
  /** `app.steer` recorded it on the tree. */
  Recorded = "recorded",
  /** A later directive replaced it before any agent read it. */
  Superseded = "superseded",
  /** An `@Agent`'s model call read it. */
  Consumed = "consumed",
  /** The tree ended without the agent it named reading it: never delivered to another (`steer-missed-target-agent`). */
  MissedTargetAgent = "missed-target-agent",
}

/** Why an execution continues (#265 S30). */
export enum ResumeReason {
  /** `app.resume` answered its pause with a decision. */
  Answered = "answered",
  /**
   * Recovery: its instance died or stopped while the execution moved, and this instance continues
   * it from its last checkpoint (taking a decision recorded meanwhile, if any).
   */
  Recovered = "recovered",
  /**
   * A pause's deadline passed (#941): its tree continues with the expiry — the step fails with
   * `StepError.PauseExpired`, or goes on with the answer the channel decided on expiry.
   */
  Expired = "expired",
  /** `app.unpause` lifted an operator's freeze (#1341c): the tree continues from its last checkpoint. */
  Unpaused = "unpaused",
}

/**
 * An execution continues: `app.resume` picked a paused one up with `decision`
 * (`ResumeReason.Answered`), or recovery continues an interrupted one (`ResumeReason.Recovered`;
 * `decision` only when it takes a recorded one). Its id is the one it started with.
 */
export interface ExecutionResumeEvent extends ExecutionEvent {
  /** Why it continues. */
  readonly reason: ResumeReason;
  /** The decision it continues with (`undefined` for a recovery that takes none). */
  readonly decision: unknown;
  /**
   * Who gave it (#267 AC4): the resume's `actor` for a `PauseRespondent.Delegate` pause, the owner
   * (`{ id: ownerId }`) for a `ThreadOwner` one (`undefined` for an unowned thread, or a recovery
   * that takes none).
   */
  readonly actor: PauseActor | undefined;
  /**
   * Why the operator unpaused it (`ResumeReason.Unpaused`, #1341c), when they said; never the
   * `reason` of this event, which is a `ResumeReason`.
   */
  readonly unpauseReason?: string | undefined;
}

/**
 * An execution was stopped (`onExecutionStop`, #1341): halted where it stood, its partial results
 * kept, nothing undone. Once per execution.
 */
export interface ExecutionStopEvent extends ExecutionEvent {
  /** Why it was stopped, when the operator said. */
  readonly reason?: string | undefined;
  /** What it cost, all its passes together. */
  readonly spend: CostReport;
}

/**
 * An execution was cancelled (`onExecutionCancel`, #1341) — a running one, or one that rested
 * paused: aborted, and what it had left undoable undone. Once per execution; a cancel whose undo
 * failed is `onExecutionError` (`ExecutionError.CompensationFailed`).
 */
export interface ExecutionCancelEvent extends ExecutionEvent {
  /** Why it was cancelled, when the operator said. */
  readonly reason?: string | undefined;
  /** The undo actions that ran for it (#340); `[]` when none ran. */
  readonly compensations: readonly CompensationRecord[];
  /** What it cost, all its passes together. */
  readonly spend: CostReport;
}

/**
 * An execution failed (`onExecutionError`) — also after a resume — or a resume of a paused one was
 * refused as incompatible (`ExecutionError.IncompatibleResume`; it stays paused). A cancel is
 * `onExecutionCancel`, never an error.
 */
export interface ExecutionErrorEvent extends ExecutionEvent {
  readonly error: Error;
  /**
   * The undo actions that ran for the execution before it ended (#340): its side paths' and its
   * automatic undo's, each a `CompensationRecord`; `[]` when none ran.
   */
  readonly compensations: readonly CompensationRecord[];
}

/**
 * A step's `executionContext.onInterrupted` cleanup threw (`onInterruptCleanupError`, #1341b): the
 * cleanups after it still ran, and the execution's own outcome is unchanged — `onExecutionError` is
 * only for what an execution fails with. A node event: `step` is the interrupted step.
 */
export interface InterruptCleanupErrorEvent extends NodeEvent {
  /** The component whose step was interrupted. */
  readonly component: ComponentRecord;
  /** Why the step was interrupted. */
  readonly reason: InterruptReason;
  /** What the cleanup threw. */
  readonly error: unknown;
}

/** What a caller asked the app for (#269): `app.execute`, `app.resume` or `app.cancel`. */
export enum ExecutionOperation {
  Execute = "execute",
  Resume = "resume",
  Cancel = "cancel",
  /** `app.stop` (#1341b). */
  Stop = "stop",
  /** `app.pause` (#1341c). */
  Pause = "pause",
  /** `app.unpause` (#1341c). */
  Unpause = "unpause",
  /** `app.steer` (#1529). */
  Steer = "steer",
  /** `app.enqueue` (#1614). */
  Enqueue = "enqueue",
  /** `app.enqueueResume` (#1614). */
  EnqueueResume = "enqueue-resume",
}

/**
 * A request the app refused before any execution work (`onExecutionRejected`): a thread of another
 * owner, a resume with nothing paused, an unknown thread, invalid start input or context values, an
 * exhausted budget, a stopping app. No execution started or was located, so it carries no
 * `executionId` (never another owner's) and never the input values; the error is still thrown.
 */
export interface ExecutionRejectedEvent {
  /** The app call that was refused. */
  readonly operation: ExecutionOperation;
  /** The thread the request named; absent for an `execute` without one. */
  readonly threadId?: string;
  /** The tenant the request named (`"default"` when it named none, or its values were invalid). */
  readonly tenantId: string;
  /** The error's stable code (`execution.thread-owner-mismatch`, `run.not-paused`, `validation.dto-invalid`, …). */
  readonly code: string;
  /** What went wrong, without the input values (`invalid WorkflowStartTextDto at text`). */
  readonly message: string;
}
