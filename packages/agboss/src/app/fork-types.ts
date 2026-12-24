import type { ErrorRecord } from "../core/error-record.js";
import type { HandledErrorRecord } from "../flow/runtime/child-records.js";
import type { SidePathRecord } from "../flow/runtime/limits.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import type { OutdatedValueRecord, ScopeRecords } from "../flow/runtime/records.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";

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
  /** How many of the source's steps the fork does not run again. */
  readonly skippedUpstreamSteps: number;
  /** The slots of the scope the fork starts with. */
  readonly rehydratedSlots: readonly string[];
}
