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
import type { ExecutionStreamEvent } from "../run/types.js";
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

/** Where a fork's state came from (#1621): what this version reads is a kept or exported record, both masked. */
export type ForkSourceKind = "execution-history" | "exported-record";

/** What `app.fork` takes (#1621): the execution, the step to start from and how it runs. */
export interface ForkExecutionRequest {
  readonly executionId: string;
  /** `"<nodeId>"` or `"<nodeId>:<visit>"`; the visit is needed when the node ran more than once. */
  readonly fromStep: string | ForkStepTarget;
  /** Offline exported records (`agboss executions export`); omit to read the application's own history. */
  readonly records?: readonly ExecutionHistoryRecord[];
  /** A dry run (#1620) with these options; left out or `true`: with none. No write is made. `false` is `fork.needs-dry-run`. */
  readonly dryRun?: boolean | DryRunOptions;
  /**
   * Boundary mocks (`tools`, `actions`, `a2a`, `mcp`, `idempotency`), validated against their DTOs: each lies over the one
   * of its name in `dryRun.mocks`. A tool or action the workflow does not have is `fork.unknown-override-target`.
   */
  readonly overrides?: { readonly mocks?: DryRunMocks };
  readonly signal?: AbortSignal;
  readonly onStream?: (event: ExecutionStreamEvent) => void;
  /** Also return the new execution's record (`result.record`). */
  readonly includeRecord?: boolean;
}

/** The version of a workflow and the hash of its configuration. */
export type ForkWorkflowVersion = Pick<WorkflowRecord, "version" | "configHash">;

/** What a fork says of itself (#1621). */
export interface ForkProvenance {
  readonly sourceExecutionId: string;
  readonly sourceThreadId: string;
  readonly sourceStatus: ExecutionHistoryStatus;
  readonly sourceKind: ForkSourceKind;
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
  };
  /** Whether the fork's agents remember the earlier turns of the source's thread: `false`, its thread is a new one. */
  readonly hasThreadMemory: boolean;
  readonly forkedFromStep: { readonly nodeId: string; readonly visitNumber: number };
  /** The steps of the source the fork did not run again. */
  readonly skippedUpstreamSteps: number;
  readonly rehydratedSlots: readonly string[];
  /** Every mock the fork ran with, its dry run's own too, as `<group>.<name>`. */
  readonly appliedOverrides: { readonly mocks: readonly string[] };
}

/** The result of a fork: the new execution's output, what it forked from and, in a dry run, what it would have written. */
export type ForkExecutionOutput<TOutput = unknown> = ExecutionOutput<TOutput> & {
  readonly fork: ForkProvenance;
  readonly simulation?: SimulationReport;
};
