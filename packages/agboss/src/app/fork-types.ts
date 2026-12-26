import type { PauseActor } from "../channels/pause-contexts.js";
import type { ComponentModelConfig, PromptOverride } from "../config/overlay-types.js";
import type { StepEffectClass } from "../components/step-effect.js";
import type { ErrorRecord } from "../core/error-record.js";
import type { WorkflowRecord } from "../flow/context/execution-context.js";
import type { HandledErrorRecord } from "../flow/runtime/child-records.js";
import type { ExecutionStepRecord } from "../flow/runtime/step-records.js";
import type { SidePathRecord } from "../flow/runtime/limits.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import type { OutdatedValueRecord, ScopeRecords } from "../flow/runtime/records.js";
import type {
  ExecutionHistoryRecord,
  ExecutionHistoryStatus,
} from "../infrastructure/execution-history-types.js";
import type { ExportedExecutionRecord } from "../infrastructure/record-seal.js";
import type { TenantValues } from "../flow/context/context-values.js";
import type { ExecutionStreamEvent } from "../run/types.js";
import type { Usd } from "../units/index.js";
import type { DryRunMocks, DryRunOptions, SimulationReport } from "./simulate-types.js";
import type { ExecutionOutput } from "./types.js";

/** The step a fork starts from (#1621): a node, and its visit when it ran more than once. */
export interface ForkStepTarget {
  readonly nodeId: string;
  readonly visit?: number;
}

/** What of a source record the rehydrator reads (#1621): a kept record or an exported one. */
export type ForkSource = Pick<
  ExecutionHistoryRecord,
  | "executionId"
  | "status"
  | "start"
  | "input"
  | "steps"
  | "scope"
  | "outdatedValues"
  | "lastError"
  | "compensations"
  | "payloadCompacted"
  | "checkpointUnreadable"
>;

/** What of the workflow's graph the rehydrator reads. */
export type ForkGraph = Pick<RuntimeGraph, "nodes" | "branchNodes" | "launches">;

/** One visit a fork can start from: `index` is its place among the source's steps (`steps.length` for the frontier). */
export interface ForkVisit {
  readonly nodeId: string;
  readonly visitNumber: number;
  readonly index: number;
}

/** The execution state right before a visit (#1621): what the graph is entered with. */
export interface ForkRehydrated {
  readonly target: ForkVisit;
  /** The `name` of the workflow start the source began at, and its input. */
  readonly start: string;
  readonly startInput: unknown;
  readonly scope: ScopeRecords;
  readonly outdatedValues: readonly OutdatedValueRecord[];
  readonly path: readonly string[];
  readonly visits: Readonly<Record<string, number>>;
  /** Visits of agents and routers so far (`maxSteps`). */
  readonly steps: number;
  readonly lastError: ErrorRecord | null;
  readonly sidePath: SidePathRecord | null;
  readonly handledErrors: readonly HandledErrorRecord[];
  /** The steps before the visit as the fork's own record keeps them: marked replayed, no spend (none ran). */
  readonly stepRecords: readonly ExecutionStepRecord[];
  /** How many of the source's steps the fork does not run again. */
  readonly skippedUpstreamSteps: number;
  /** The slots of the scope the fork starts with. */
  readonly rehydratedSlots: readonly string[];
}

/**
 * Where a fork's state came from (#1621): the checkpoint of an execution that rests paused or held, a kept record, or
 * one the caller handed in (`records`).
 */
export type ForkSourceKind = "live-checkpoint" | "execution-history" | "exported-record";

/**
 * How the calls of a fork that the source made too are answered (#1621), in a dry run: `"live"` — reads run, writes are
 * simulated; `"replay-then-live"` — a call with the very input of a kept one gets the kept answer, any other runs as
 * `"live"` says; `"frozen"` — only kept answers and mocks, any other call and every request but a model's stops the fork.
 */
export type ForkBoundaryMode = "live" | "replay-then-live" | "frozen";

/** Something the source did that a live fork can reach again (#1621). */
export interface ForkSourceEffect {
  /** The visit of the source that did it, `<nodeId>:<visit>`. */
  readonly step: string;
  /** The action, the tool, the child workflow, or the `<target>.<operation>` of a call that left the system. */
  readonly component: string;
  readonly kind: "action" | "tool" | "workflow" | "outbound-call";
  /** Whether the source did it before the step the fork starts from (a loop can lead the fork back to it). */
  readonly isBeforeFork: boolean;
  /**
   * What a live fork does when it gets there: `"may-repeat"` — it is done again, for a fork's steps have idempotency keys
   * of their own; `"replayed-under-same-key"` — the source completed the call under a business key: the fork gets that answer when
   * it asks under the very same key and the answer is still kept, and does it again otherwise. The fork never undoes an effect it
   * was given so, also when it fails; a step with such an effect and one of its own holds the fork at its undo, for a person to
   * settle. What the source has begun to undo is given to nobody: the call is refused (`idempotency.effect-undone`).
   */
  readonly onLiveFork: "may-repeat" | "replayed-under-same-key";
}

/** What a fork runs with in place of what the application declares, for this one run (#1621); a dry run's only. */
export interface ForkOverrides {
  /** Ephemeral profile(s) layered over the instance's own (`"economy"`, `"prod,economy"`, or `["prod", "economy"]`). */
  readonly profile?: string | readonly string[];
  /** The prompt of an agent, by its name: a text, checked as a prompt in the code is. */
  readonly prompts?: Readonly<Record<string, PromptOverride>>;
  /**
   * The model of an agent, router, judge, guardrail or arbiter, by its name: `"[provider:]model"`, or its model and
   * `@ModelProvider` (a class or its name).
   */
  readonly models?: Readonly<Record<string, ComponentModelConfig | string>>;
  /** Boundary mocks of the dry run (`tools`, `actions`, `a2a`, `mcp`, `idempotency`), validated against their DTOs. */
  readonly mocks?: DryRunMocks;
}

/** What `app.fork` takes (#1621): the execution, the step to start from and how it runs. */
export interface ForkExecutionRequest {
  readonly executionId: string;
  /** `"<nodeId>"` or `"<nodeId>:<visit>"`; the visit is needed when the node ran more than once. */
  readonly fromStep: string | ForkStepTarget;
  /**
   * Offline exported records (`agboss executions export`), for an execution the application's own history no longer has: its
   * record there always wins. A live fork takes only sealed ones (`fork.untrusted-source`), each as `exportedRecordOfJson`
   * reads it.
   */
  readonly records?: readonly ExportedExecutionRecord[];
  /**
   * The tenant's other values, as `execute` takes them. A live fork, and one of a record this application does not vouch
   * for, has these alone; in any other dry run the record's stand for one left out, but its `weight`.
   */
  readonly tenant?: TenantValues & Readonly<Record<string, unknown>>;
  /** The execution context's values, as `execute` takes them; read from the record where `tenant` is. */
  readonly execution?: Readonly<Record<string, unknown>>;
  /**
   * Whose thread it is: the owner of the source's thread, exactly as `execute` and `resume` take it (absent for a thread
   * without one). Another owner's execution is `fork.source-not-found`, before its checkpoint or files are read.
   */
  readonly ownerId?: string;
  /**
   * Who asks for the fork: named on the first row of the fork's own `app.getStatusHistory`, and by a pseudonym in the row a
   * live fork, and any fork with `anyOwner`, leaves in the audit log of the source (`app.auditLogOf`), which no erasure reaches.
   * Without `anonymisationSecret` or `piiSecret` there is no pseudonym, and the row names nobody.
   */
  readonly actor?: PauseActor;
  /** An operator's way to a thread whatever its owner is: only with `actor`, never with `ownerId`. */
  readonly anyOwner?: boolean;
  /**
   * Default `true` (#1620): no write is made. `false` runs live on a new execution and thread, and is refused wherever the
   * record does not prove that going on is safe: `ForkError` names the reason, and where to fork from instead. A live fork is
   * kept with its source: an erasure that takes the source takes the whole thread of the fork, its later turns too.
   */
  readonly dryRun?: boolean | DryRunOptions;
  /**
   * Required (`true`) when `dryRun === false` and the source state holds masked/surrogated values rather than an unmasked live
   * checkpoint; without it the fork refuses with `fork.surrogate-live-refused`.
   */
  readonly allowSurrogateLiveEffects?: boolean;
  /**
   * Prompts, models, profile and mocks of this fork alone, in a dry run; a name the workflow does not have is
   * `fork.unknown-override-target`. A live fork refuses profile, prompts and models (`fork.unkept-override`): they are not kept with it.
   */
  readonly overrides?: ForkOverrides;
  /**
   * Default `true`: surrogates stand for every masked value, a paused execution's too. `false` gives the fork of a paused
   * or held execution the real values of its checkpoint; a kept or exported record has none to give.
   */
  readonly surrogatePii?: boolean;
  /** Default `"live"`; the other two are a dry run's only. */
  readonly boundaryMode?: ForkBoundaryMode;
  /** The most the fork may spend, on top of the application's budgets, which hold all the same: past it, `LimitError.Budget` (`"fork-budget"`). */
  readonly maxSpendUsd?: Usd;
  readonly maxTokens?: number;
  /** Called with what the fork is made of before its first step; one that throws stops it with nothing run. */
  readonly onReady?: (fork: ForkProvenance) => void | Promise<void>;
  /**
   * For a live fork: the `id` of every effect in `result.fork.effects` of its dry run, exactly. One it can reach that is not
   * named here is `fork.unacknowledged-effects`, before anything runs.
   */
  readonly acknowledgeNonIdempotentEffects?: readonly string[];
  readonly signal?: AbortSignal;
  readonly onStream?: (event: ExecutionStreamEvent) => void;
  /** Also return the new execution's record (`result.record`). */
  readonly includeRecord?: boolean;
}

/** Something a fork can do from its step on that no business key is proven to hold back (#1621). */
export interface ForkEffect {
  /** Its place, the workflows from the root first: `ship-action`, `answer-agent.note-tool`, `billing-workflow/charge-action`. */
  readonly id: string;
  readonly kind: "action" | "tool";
  /**
   * What it says of a repeat: `"at-least-once"`, or `"idempotent"` — under keys that may be the step's own, which are new in a
   * fork; `undefined` for one that says nothing.
   */
  readonly effect: StepEffectClass | undefined;
}

/** The version of a workflow and the hash of its configuration. */
export type ForkWorkflowVersion = Pick<WorkflowRecord, "version" | "configHash">;

/** What a fork says of itself (#1621). */
export interface ForkProvenance {
  readonly sourceExecutionId: string;
  readonly sourceThreadId: string;
  readonly sourceStatus: ExecutionHistoryStatus;
  readonly sourceKind: ForkSourceKind;
  /** Whether this application says the record is as it wrote it: its own history's, or under its seal. */
  readonly isVouched: boolean;
  /** Whether the state the fork starts from has a value that was masked: `maskedFields` is not empty. */
  readonly isSurrogated: boolean;
  /** The masked fields of that state, by path (`input.<field>`, `scope.<slot>.<field>`): the fork runs on a stand-in for each. */
  readonly maskedFields: readonly string[];
  /** Whether one of them is still a placeholder, a partial mask or a summary: nothing could stand for it. */
  readonly hasRedactedFields: boolean;
  /** The workflow the source ran and the one the fork runs: a changed one can make its steps mean something else. */
  readonly workflow: {
    readonly source: ForkWorkflowVersion;
    readonly current: ForkWorkflowVersion;
    readonly isChanged: boolean;
    /** The nodes that are new or not what the source ran; none when the record cannot tell (`isChanged` then says all there is). */
    readonly changedNodes: readonly string[];
  };
  /** Whether the fork's agents remember turns of the source's thread before it; its own thread is a new one and has no copy of them. */
  readonly hasThreadMemory: boolean;
  readonly forkedFromStep: { readonly nodeId: string; readonly visitNumber: number };
  /** The steps of the source the fork did not run again. */
  readonly skippedUpstreamSteps: number;
  readonly rehydratedSlots: readonly string[];
  /** What a live fork from this step can do again, or do beside the source: a live one names each in `acknowledgeNonIdempotentEffects`. */
  readonly effects: readonly ForkEffect[];
  /** The overridden prompts and models by name, and every mock the fork ran with, its dry run's own too, as `<group>.<name>`. */
  readonly appliedOverrides: {
    readonly prompts: readonly string[];
    readonly models: readonly string[];
    readonly mocks: readonly string[];
  };
  /** The operator who forked a thread whatever its owner is (`anyOwner`). */
  readonly operator?: string;
  readonly boundaryMode: ForkBoundaryMode;
  /** How many calls the source's kept answers gave, and how many had none; absent under `"live"`. */
  readonly replay?: { readonly hits: number; readonly misses: number };
  /** What the source did that a live fork from this step can reach again. */
  readonly sourceEffects: readonly ForkSourceEffect[];
}

/** The result of a fork: the new execution's output, what it forked from and, in a dry run, what it would have written. */
export type ForkExecutionOutput<TOutput = unknown> = ExecutionOutput<TOutput> & {
  readonly fork: ForkProvenance;
  readonly simulation?: SimulationReport;
};
