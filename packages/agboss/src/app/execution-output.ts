import type { HoldReason } from "../infrastructure/execution-hold.js";
import type { CompensationRecord } from "../flow/compensation.js";
import type {
  AGBossTypes,
  InstanceOrSelf,
  MissingGeneratedTypes,
  WorkflowStartEntry,
} from "../flow/generated-types.js";
import type { LaunchRecord } from "../flow/runtime/launch/records.js";
import type { ChildExecutionRecord, HandledErrorRecord } from "../flow/runtime/child-records.js";
import type { CostReport } from "../finops/usage.js";
import type { ExecutionRecord } from "../flow/runtime/execution-record.js";
import type { ToolCallRecord } from "../flow/runtime/tool-calls.js";
import type { RagCallRecord } from "../flow/runtime/rag-calls.js";
import type { ComponentRecord } from "../flow/runtime/records.js";
import type { PendingPause } from "../pause/index.js";
import type { Compacted } from "../run/compaction.js";
import type { ExecutionStatus } from "./types.js";
import type { SimulationReport } from "./simulate-types.js";

/** What every outcome of an execution carries, whatever its status. */
export interface ExecutionOutputBase {
  /** The execution's thread: `options.threadId` to continue it. */
  readonly threadId: string;
  /** The tenant of the thread (#261): `"default"` when the execution named none. */
  readonly tenantId: string;
  /**
   * The execution's id: the same in its observer events, `executionContext.executionId`, its
   * record and its trace, and kept by its resumes.
   */
  readonly executionId: string;
  /** Node ids (component names) in the order the execution visited them. */
  readonly path: readonly string[];
  readonly spend: CostReport;
  /**
   * Its parallel launches (#273), in the order they joined: each one's id, how many items (or
   * listed targets) there were and were launched — `{ items: 200, taken: 50 }` after `takeFirst` —
   * and how each branch ended.
   */
  readonly launches: readonly LaunchRecord[];
  /**
   * Its child executions that ended (#263), in the order they ended: each one's id, workflow, item,
   * start, how it ended (`ChildExecutionStatus`), its finish or error, its own spend and its own
   * children — nested records, never in the thread's conversation history.
   */
  readonly children: readonly ChildExecutionRecord[];
  /** The failures an `.onError` side path took, in order (`toHaveHandledError`). */
  readonly handledErrors: readonly HandledErrorRecord[];
  /**
   * The undo actions that ran (#340), in the order they ended: on a side path
   * (`CompensationReason.SidePath`) or automatically — a failed join's finished branches
   * (`JoinFailed`), a cancel's open actions — each with the step it undid, how it ended and when
   * (`toHaveCompensated`).
   */
  readonly compensations: readonly CompensationRecord[];
  /**
   * Its own agents' tool calls (#395), in call order — each with its step (the tool and the agent's
   * visit), input, output, `ToolCallStatus`, error and times; a child's are in `result.children`.
   * Real values, like `output`; `result.record.toolCalls` holds them masked.
   */
  readonly toolCalls: readonly ToolCallRecord[];
  /**
   * Its own agents' searches of knowledge bases (#887), in the order they ran — each with the `@Rag`,
   * the query, the passages found (with their `id`s) and the agent that asked; a child's are in
   * `result.children`. Real values, like `toolCalls`; `ragCallsOf(Handbook, result.retrievals)` types
   * one knowledge base's.
   */
  readonly retrievals: readonly RagCallRecord[];
  /** What the compactions did before this execution read its thread (#120 S132), when one did. */
  readonly compacted?: readonly Compacted[];
  /** The conversation in the tracing UI (session = thread), when tracing is on. */
  readonly traceUrl?: string;
  /** The full execution record, with `app.execute(…, { includeRecord: true })`. */
  readonly record?: ExecutionRecord;
  /** What a dry run intercepted instead of writing (#1620): only with `dryRun` / `app.simulate`. */
  readonly simulation?: SimulationReport;
}

/** The execution reached a workflow finish: `output` is the finish's output DTO, the business result only. */
export interface FinishedExecutionOutput<
  TOutput = unknown,
  TFinish extends string = string,
> extends ExecutionOutputBase {
  readonly status: ExecutionStatus.Finished;
  /** The workflow finish the execution reached. */
  readonly finish: ComponentRecord<TFinish>;
  readonly output: TOutput;
  readonly pending: readonly [];
  readonly reason?: undefined;
}

/** The execution waits for answers: `pending` lists every pause it waits for (#267 AC1). */
export interface PausedExecutionOutput extends ExecutionOutputBase {
  readonly status: ExecutionStatus.Paused;
  /**
   * Every pause the execution waits for — several when parallel branches each wait. A
   * `PauseRespondent.Delegate` pause comes without its `pauseId`.
   */
  readonly pending: readonly PendingPause[];
  /**
   * An operator's `app.pause` froze it (#1341c): `pending` may be empty (it was parked at a step
   * boundary) or list the business pauses that wait too (`dual_paused`); nothing but `app.unpause`
   * moves it.
   */
  readonly isExternallyPaused: boolean;
  /** Why the operator paused it, when they said (only with `isExternallyPaused`). */
  readonly reason?: string | undefined;
  /**
   * The framework holds it (#1458): it could not continue it safely and no step ran — `holdReason` says
   * why. Nothing is undone and its checkpoint is as it was; `app.liftHold` or `app.cancelHeld` decides.
   * Absent otherwise.
   */
  readonly isHeld?: true;
  /** Why the framework holds it (only with `isHeld`). */
  readonly holdReason?: HoldReason;
  readonly finish?: undefined;
  readonly output?: undefined;
}

/** The execution was stopped (#1341): halted where it stood, its partial results kept, nothing undone. */
export interface StoppedExecutionOutput extends ExecutionOutputBase {
  readonly status: ExecutionStatus.Stopped;
  readonly pending: readonly [];
  readonly reason?: string | undefined;
  readonly finish?: undefined;
  readonly output?: undefined;
}

/**
 * The execution was cancelled (#1341): aborted, and what it had left undoable undone
 * (`compensations`). A cancel whose undo failed rejects with `ExecutionError.CompensationFailed`
 * instead.
 */
export interface CancelledExecutionOutput extends ExecutionOutputBase {
  readonly status: ExecutionStatus.Cancelled;
  readonly pending: readonly [];
  readonly reason?: string | undefined;
  readonly finish?: undefined;
  readonly output?: undefined;
}

/**
 * What one execution (or resume) of the app ended with, a union on `status`: `output` and `finish`
 * when it reached a workflow finish, `pending` when it waits for answers, `reason` when it was
 * stopped or cancelled; `path` = the node ids it visited, `spend` = its cost; `record` only with
 * `{ includeRecord: true }`.
 */
export type ExecutionOutput<TOutput = unknown> =
  | FinishedExecutionOutput<TOutput>
  | PausedExecutionOutput
  | StoppedExecutionOutput
  | CancelledExecutionOutput;

/**
 * The `Finished` branch of `WorkflowExecutionOutput<TStart>` (#1341): before `agboss check`
 * generates types, keeps `Finished` with `MissingGeneratedTypes` so narrowing never collapses to
 * `never`; after codegen, distributes over each reachable finish name and its output DTO.
 */
export type WorkflowFinishedExecutionOutput<TStart> = [
  WorkflowStartEntry<InstanceOrSelf<TStart>> extends {
    readonly finishes: infer TFinishes extends string;
  }
    ? TFinishes
    : never,
] extends [never]
  ? FinishedExecutionOutput<MissingGeneratedTypes>
  : (
        WorkflowStartEntry<InstanceOrSelf<TStart>> extends {
          readonly finishes: infer TFinishes extends string;
        }
          ? TFinishes
          : never
      ) extends infer TFinish extends string
    ? TFinish extends keyof AGBossTypes.Outputs
      ? FinishedExecutionOutput<AGBossTypes.Outputs[TFinish], TFinish>
      : FinishedExecutionOutput<unknown, TFinish>
    : never;

/**
 * What `app.execute(Start, …)` resolves with (#1341): `WorkflowFinishedExecutionOutput<TStart>`
 * distributed per reachable `@WorkflowFinish`, or `Paused` / `Stopped` / `Cancelled`.
 */
export type WorkflowExecutionOutput<TStart> =
  | WorkflowFinishedExecutionOutput<TStart>
  | PausedExecutionOutput
  | StoppedExecutionOutput
  | CancelledExecutionOutput;
