import { createHash, randomBytes } from "node:crypto";
import type { SteerSeam } from "./steer-seam.js";
import type { Milliseconds } from "../../units/index.js";
import type { DeclaredCriterion } from "../../judges/declarative-judge.js";
import { UNREADABLE_ARGUMENTS } from "../../prompts/agents.js";
import type { BudgetCheck } from "../../budgets/execution-budgets.js";
import type { ExecutionObserverManager } from "../../core/observer-manager.js";
import type { AIMessage, AIMessageChunk } from "../../langchain-adapter/messages.js";
import type { HeldStepError } from "../../flow/runtime/hold-errors.js";
import type { JudgeBinding, ModelBinding } from "../../llm/registry.js";
import type { KnowledgeSource } from "../../rag/types.js";
import type { AnyTool } from "../../tools/index.js";
import type { FileRuntime } from "../../files/visit-files.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { ToolInlineFiles } from "../../files/inline-offload.js";
import type { ResolvedModelFiles } from "../../files/file-settings.js";
import type { Bytes } from "../../units/index.js";
import type { AnswerTools } from "../../flow/runtime/answer-tools.js";
import type { PiiPolicySet } from "../../pii/policy-set.js";
import type { RuntimeGuardrail } from "../../guardrails/runtime.js";
import type { ToolInterceptorChains } from "../../tool-interceptors/runtime.js";
import type { ToolCallApproval } from "./approval.js";
import type { JudgePoints } from "./judge-points.js";
import type { AgentLoopLimits, ResolvedLoopPolicy } from "./limits.js";
import type { JudgeOutputShape, RunnableJudge } from "../../components/judge-decorators.js";

/** Everything needed to run one configured agent. */
export interface AgentDefinition {
  readonly name: string;
  readonly binding: ModelBinding;
  /** The agent's instructions: static text (#270 Q51). */
  readonly instructions: string;
  readonly tools: readonly AnyTool[];
  /** How it answers with its `output` (S6); none for a text agent. */
  readonly answerTools: AnswerTools;
  readonly limits: AgentLoopLimits;
  /** Its declared spin protection (#1525); absent: its loop is never stopped or reminded for repeating itself. */
  readonly loopPolicy?: ResolvedLoopPolicy;
  /**
   * What its model reads of one tool result (a tool without its own) and of each context-mode
   * knowledge block at most (#336): its workflow's `defaults.tools.maxResultSize`, else 128 KB.
   */
  readonly maxResultSize: Bytes;
  /** The files its model reads (#899); absent = none: no byte goes to the model. */
  readonly files?: ResolvedModelFiles;
  /** Context-mode knowledge bases: retrieved before the first model call. */
  readonly knowledge: readonly KnowledgeSource[];
  /** Quality gates of the reply (`@Agent({ judges })`), each with its own model; none = no gate. */
  readonly judges?: readonly AgentJudge[];
  /** How often a reply the judges rejected is retried before `StepError.QualityGate`; default 0. */
  readonly maxRetries?: number;
}

/** One `@Judge` of an agent: its name, its instance (from the container) and its model (chat or decisions; none for a code judge). */
export interface AgentJudge {
  readonly name: string;
  readonly handler: RunnableJudge;
  /** What it judges (`@Judge({ output })`): the shape of its input. */
  readonly output: JudgeOutputShape;
  /** Its model; none for a code judge (`$0`). */
  readonly binding?: JudgeBinding;
  /** How many calls of its own model one `judge()` may make (#1462). */
  readonly maxModelCalls?: number;
  /** A code judge's wall-clock bound: the cascade's `defaults.actions.timeout` (#1462); none: no cut. */
  readonly codeTimeout?: Milliseconds;
  /** A declarative judge's criterion (#1290): its model decides it, its class has no code. */
  readonly declared?: DeclaredCriterion;
}

/** What an agent's loop is built from. */
export interface AgentLoopDeps {
  readonly agent: AgentDefinition;
  readonly bundle: string;
  /** The execution's budgets (#261), checked before every model call. */
  readonly budgets: BudgetCheck;
  /** Set only with a pause seam: which calls wait for a decision, and how it is asked. */
  readonly approval?: ToolCallApproval | undefined;
  readonly judges: JudgePoints;
  /** Holds the reply of a model whose served snapshot is not the sealed one (#1461): the error to raise, or none. */
  readonly snapshotGuard?: ((response: AIMessageChunk) => HeldStepError | undefined) | undefined;
  /** The PII policies at the agent's model (#120): masked into it, revealed out of it. */
  readonly pii?: PiiPolicySet;
  /** Its input guardrails (#120): on what its model reads of the visit, masked, before the first call. */
  readonly guardrails?: readonly RuntimeGuardrail[];
  /** Its tool interceptors (#384): the chain of its calls to each tool, outer first. */
  readonly interceptors?: ToolInterceptorChains;
  readonly observer?: ExecutionObserverManager;
  /** What it reads its files with (#899); absent: the agent did not opt in. */
  readonly fileRuntime?: FileRuntime | undefined;
  /** Brings the inline files of a tool's output under the inline cap (#1316); absent: nothing is held to it. */
  readonly inlineFiles?: ToolInlineFiles | undefined;
  /** Where an answer that is withheld, or files that cannot be shown, are logged (#1763). */
  readonly log?: FrameworkLog | undefined;
  /**
   * Mints the run's `<system-reminder>` token (#1527), at its first guide: from the application's
   * `IdGenerator` (random in production, sequential under `testWith` and an eval attempt, so a
   * replay reads the same bytes); random bytes for a loop of no application.
   */
  readonly reminderTokens?: (() => string) | undefined;
  /** Where it reads an operator's directive before each model call (#1529); absent: none is read. */
  readonly steering?: SteerSeam | undefined;
  /** Whether an outbound call was settled or reconciled as not executed (#1843): lets the repeat guard allow it again. */
  readonly isCallNotExecuted?: ((callId: string) => Promise<boolean>) | undefined;
}

/** One tool call of a move, with its id (assigned by the loop when the model gives none). */
export interface ToolCallRequest {
  readonly callId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

/** The tool calls of a move, in the model's order. */
export const callsOf = (move: AIMessage | null): ToolCallRequest[] =>
  (move?.tool_calls ?? []).map((call) => ({
    callId: call.id ?? "",
    tool: call.name,
    args: call.args,
  }));

/**
 * A tool call of a move whose arguments are no JSON (the model's `invalid_tool_calls`: a truncated
 * call, #395): it never runs — the model reads why and tries again.
 */
export interface InvalidToolCallRequest {
  readonly callId: string;
  readonly tool: string;
  /** The arguments as the model sent them: unparsed text. */
  readonly args: string;
  /** Why they could not be read. */
  readonly problem: string;
}

/** The calls of a move whose arguments are no JSON, in the model's order. */
export const invalidCallsOf = (move: AIMessage | null): InvalidToolCallRequest[] =>
  (move?.invalid_tool_calls ?? []).map((call) => ({
    callId: call.id ?? "",
    tool: call.name ?? "",
    args: call.args ?? "",
    problem: call.error ?? UNREADABLE_ARGUMENTS,
  }));

export const toolNamed = (agent: AgentDefinition, name: string): AnyTool | undefined =>
  agent.tools.find((tool) => tool.name === name);

/** Whether a call — read or not — is to one of the agent's answer tools. */
export const isAnswerCall = (
  agent: AgentDefinition,
  call: Pick<ToolCallRequest, "tool">,
): boolean => agent.answerTools.tools.some((tool) => tool.name === call.tool);

/** The run's token of 64 bits, as 16 hex digits, from a fresh id or random bytes. */
export const reminderTokenOf = (seed: string): string =>
  createHash("sha256").update(`agboss/system-reminder/v1:${seed}`).digest("hex").slice(0, 16);

/** A token of random bytes: what a loop with no id source mints. */
export const randomReminderToken = (): string => randomBytes(8).toString("hex");

/**
 * The run's reminder token as kept (#1527): its text, or `""` — none yet, and a state that holds no
 * text there (a loop state built before the channel) has none either: never framed with a stray value.
 */
export const keptReminderTokenOf = (state: { readonly reminderToken?: unknown }): string =>
  typeof state.reminderToken === "string" ? state.reminderToken : "";
