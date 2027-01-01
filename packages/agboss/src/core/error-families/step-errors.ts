import { defineFamily, type FamilyConstructor, type PaidErrorVariant } from "./family.js";
import type { ModelFileLimit as FileLimit } from "../../files/model-files.js";
import type { WorkflowRecord } from "../../flow/context/execution-context.js";
import type { JudgeRejection, StepCoordinates } from "../../graph/step-coordinates.js";
import { MORE_STEP_SPECS } from "./step-error-specs-more.js";
import {
  STEP_SPECS,
  StepErrorKind,
  type CodeTimeoutFacts,
  type PauseExpiredFacts,
  type StepDefaulted,
} from "./step-error-specs.js";
import type { Milliseconds } from "../../units/index.js";
// a paid family: its errors read their spend through the report finops/cost-report sets
import "../../finops/cost-report.js";

export { StepErrorKind } from "./step-error-specs.js";

/** A step of the run failed (#273 S22): which step (`component`, `nodeId`, `visitNumber`, `itemIndex`), what it spent (`usage`, `spend`) and why. A limit, a cancellation or a lost lease is never a step's failure: `LimitError` and `ExecutionError` are their own families. */
export type StepError =
  | StepError.Agent
  | StepError.AgentAnswerInvalid
  | StepError.QualityGate
  | StepError.Action
  | StepError.ActionOutcomeUnknown
  | StepError.CodeTimeout
  | StepError.Router
  | StepError.RouterDecision
  | StepError.ExternalTask
  | StepError.PauseExpired
  | StepError.Arbiter
  | StepError.QuorumNotReached
  | StepError.Child
  | StepError.ChildWorkerUnavailable
  | StepError.Guardrail
  | StepError.ToolBlocked
  | StepError.RerankFailed
  | StepError.RagIndexEmpty
  | StepError.Memory
  | StepError.ModelFileLimit
  | StepError.FileMaskingFailed
  | StepError.TranscriptionIncomplete;

/** The variants of `StepError`, each with the facts it carries. */
export declare namespace StepError {
  /** An agent's loop failed. */
  export type Agent = PaidErrorVariant<StepErrorKind.Agent, "step.agent"> &
    StepCoordinates & { readonly agent: string };
  /** An agent's answer is not what its output declares. */
  export type AgentAnswerInvalid = PaidErrorVariant<
    StepErrorKind.AgentAnswerInvalid,
    "step.agent.invalid-answer"
  > &
    StepCoordinates & { readonly agent: string; readonly attempts: number };
  /** An agent's reply still failed its judges after its retries. */
  export type QualityGate = PaidErrorVariant<StepErrorKind.QualityGate, "step.agent.quality-gate"> &
    StepCoordinates & {
      readonly agent: string;
      readonly rejections: readonly JudgeRejection[];
      readonly retries: number;
    };
  /** An action failed. */
  export type Action = PaidErrorVariant<StepErrorKind.Action, "step.action"> &
    StepCoordinates & { readonly action: string };
  /**
   * An action ran past its timeout: it may still finish, so whether its effect happened is UNKNOWN.
   * Never retried or undone by the framework — `action` names the step, for the flow's `.onError` or
   * an operator to settle. A retry from `.onError` is safe for what went through `Idempotency`.
   */
  export type ActionOutcomeUnknown = PaidErrorVariant<
    StepErrorKind.ActionOutcomeUnknown,
    "step.action.outcome-unknown"
  > &
    StepCoordinates & { readonly action: string; readonly timeout: Milliseconds };
  /**
   * The code of a read-only component — a code router, arbiter, judge, guardrail, a `@ChannelSelector`, a
   * pause hook — ran past its timeout (`defaults.actions.timeout`, #1462). Unlike an action it changes
   * nothing, so the outcome is not unknown: the step failed, and a retry is safe. `codeName` names the
   * component, `codeKind` its kind.
   */
  export type CodeTimeout = PaidErrorVariant<StepErrorKind.CodeTimeout, "step.code-timeout"> &
    CodeTimeoutFacts;
  /** A router's model call or its `route()` failed. */
  export type Router = PaidErrorVariant<StepErrorKind.Router, "step.router"> &
    StepCoordinates & { readonly router?: string | undefined };
  /** A router answered outside its routes. */
  export type RouterDecision = PaidErrorVariant<
    StepErrorKind.RouterDecision,
    "step.router.invalid-decision"
  > &
    StepCoordinates & { readonly router?: string | undefined; readonly reason: string };
  /** An external task failed. */
  export type ExternalTask = PaidErrorVariant<StepErrorKind.ExternalTask, "step.external-task"> &
    StepCoordinates & { readonly externalTask: string };
  /** A pause's deadline passed. */
  export type PauseExpired = PaidErrorVariant<StepErrorKind.PauseExpired, "step.pause-expired"> &
    StepCoordinates &
    PauseExpiredFacts;
  /** An arbiter failed. */
  export type Arbiter = PaidErrorVariant<StepErrorKind.Arbiter, "step.arbiter"> &
    StepCoordinates & { readonly arbiter: string };
  /** A quorum cannot be reached. */
  export type QuorumNotReached = PaidErrorVariant<StepErrorKind.QuorumNotReached, "step.quorum"> &
    StepCoordinates & {
      readonly launch: string;
      readonly min?: number | undefined;
      readonly counted: number;
      readonly reason: string;
      readonly expired?: readonly string[] | undefined;
    };
  /** A child workflow failed. */
  export type Child = PaidErrorVariant<StepErrorKind.Child, "step.child"> &
    StepCoordinates & { readonly childExecutionId: string; readonly workflow: WorkflowRecord };
  /**
   * A child with `ChildPlacement.OtherWorker` was claimed by no live worker besides the instance that
   * launched it within `childClaimTimeout`: it never ran there (#1286, D9). The parent's step fails.
   */
  export type ChildWorkerUnavailable = PaidErrorVariant<
    StepErrorKind.ChildWorkerUnavailable,
    "step.child-worker-unavailable"
  > &
    StepCoordinates & {
      readonly childExecutionId: string;
      readonly workflow: string;
      readonly waitedMs: number;
    };
  /** A guardrail's check failed. */
  export type Guardrail = PaidErrorVariant<StepErrorKind.Guardrail, "step.guardrail"> &
    StepCoordinates & { readonly guardrail: string; readonly reason?: string | undefined };
  /** A tool call was blocked by an interceptor. */
  export type ToolBlocked = PaidErrorVariant<StepErrorKind.ToolBlocked, "step.tool-blocked"> &
    StepCoordinates & {
      readonly agent: string;
      readonly tool: string;
      readonly interceptor: string;
      readonly reason: string;
    };
  /** A reranker failed. */
  export type RerankFailed = PaidErrorVariant<StepErrorKind.RerankFailed, "step.rerank-failed"> &
    StepCoordinates & { readonly rag: string; readonly reranker: string };
  /**
   * A knowledge base was searched and its index holds no documents for the scope (`EmptyIndexPolicy.FailStep`, the
   * default): they were never loaded. `command` builds the index; absent for a source that is filled another way. Never
   * retried: nothing changes until the documents are loaded.
   */
  export type RagIndexEmpty = PaidErrorVariant<
    StepErrorKind.RagIndexEmpty,
    "step.rag-index-empty"
  > &
    StepCoordinates & {
      readonly rag: string;
      /** Whose documents are missing; the scope's id is never named. */
      readonly scope: import("../../rag/types.js").RagScope;
      readonly command?: string | undefined;
    };
  /** A memory's compaction failed. */
  export type Memory = PaidErrorVariant<StepErrorKind.Memory, "step.memory"> &
    StepCoordinates & { readonly memory: string };
  /** A file the model was given is over a limit. */
  export type ModelFileLimit = PaidErrorVariant<
    StepErrorKind.ModelFileLimit,
    "step.model-file-limit"
  > &
    StepCoordinates & {
      readonly agent: string;
      readonly limit: FileLimit;
      readonly actual: number | string;
      readonly allowed: number | string;
    };
  /** A file could not be masked before the model. */
  export type FileMaskingFailed = PaidErrorVariant<
    StepErrorKind.FileMaskingFailed,
    "step.file-masking-failed"
  > &
    StepCoordinates & { readonly agent: string; readonly reason: string };
  /** A file's transcription is not its whole text: cut at the call's `max_tokens`, filtered, or stopped. */
  export type TranscriptionIncomplete = PaidErrorVariant<
    StepErrorKind.TranscriptionIncomplete,
    "step.transcription-incomplete"
  > &
    StepCoordinates & { readonly agent: string; readonly reason: string };
}

/** `StepError`: the family's constructor and its variants'. */
export const StepError: FamilyConstructor<
  StepError,
  {
    Agent: StepError.Agent;
    AgentAnswerInvalid: StepError.AgentAnswerInvalid;
    QualityGate: StepError.QualityGate;
    Action: StepError.Action;
    ActionOutcomeUnknown: StepError.ActionOutcomeUnknown;
    CodeTimeout: StepError.CodeTimeout;
    Router: StepError.Router;
    RouterDecision: StepError.RouterDecision;
    ExternalTask: StepError.ExternalTask;
    PauseExpired: StepError.PauseExpired;
    Arbiter: StepError.Arbiter;
    QuorumNotReached: StepError.QuorumNotReached;
    Child: StepError.Child;
    ChildWorkerUnavailable: StepError.ChildWorkerUnavailable;
    Guardrail: StepError.Guardrail;
    ToolBlocked: StepError.ToolBlocked;
    RerankFailed: StepError.RerankFailed;
    RagIndexEmpty: StepError.RagIndexEmpty;
    Memory: StepError.Memory;
    ModelFileLimit: StepError.ModelFileLimit;
    FileMaskingFailed: StepError.FileMaskingFailed;
    TranscriptionIncomplete: StepError.TranscriptionIncomplete;
  },
  StepDefaulted
> = defineFamily({
  name: "StepError",
  code: "step",
  kinds: StepErrorKind,
  paid: true,
  variants: {
    Agent: STEP_SPECS.agent,
    AgentAnswerInvalid: STEP_SPECS.agentAnswerInvalid,
    QualityGate: STEP_SPECS.qualityGate,
    Action: STEP_SPECS.action,
    ActionOutcomeUnknown: [
      "an action ran past its timeout: its effect may have happened",
      "step.action.outcome-unknown",
    ],
    CodeTimeout: ["a read-only component's code ran past its timeout", "step.code-timeout"],
    Router: STEP_SPECS.router,
    RouterDecision: STEP_SPECS.routerDecision,
    ExternalTask: STEP_SPECS.externalTask,
    PauseExpired: MORE_STEP_SPECS.pauseExpired,
    Arbiter: MORE_STEP_SPECS.arbiter,
    QuorumNotReached: MORE_STEP_SPECS.quorumNotReached,
    Child: MORE_STEP_SPECS.child,
    ChildWorkerUnavailable: [
      "a child was claimed by no other worker in time",
      "step.child-worker-unavailable",
    ],
    Guardrail: MORE_STEP_SPECS.guardrail,
    ToolBlocked: MORE_STEP_SPECS.toolBlocked,
    RerankFailed: MORE_STEP_SPECS.rerankFailed,
    RagIndexEmpty: MORE_STEP_SPECS.ragIndexEmpty,
    Memory: ["a memory's compaction failed"],
    ModelFileLimit: MORE_STEP_SPECS.modelFileLimit,
    FileMaskingFailed: MORE_STEP_SPECS.fileMaskingFailed,
    TranscriptionIncomplete: MORE_STEP_SPECS.transcriptionIncomplete,
  },
});
