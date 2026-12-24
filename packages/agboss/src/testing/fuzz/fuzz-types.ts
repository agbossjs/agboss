import type { ExecutionStatus } from "../../app/types.js";
import type { ModelFileLimit } from "../../files/model-files.js";
import type { CompensationReason } from "../../flow/compensation.js";

/**
 * What `fuzzWorkflowPaths` reports (#1623): plain JSON, so `agboss test --fuzz --json` can embed it
 * as it is. Every path and violation names the seed that reproduces it.
 */

/** One undo action a path ran, with its place in the order the undoable actions succeeded in. */
export interface FuzzedCompensation {
  /** The undone action's node id. */
  readonly action: string;
  /** The undo action's name. */
  readonly compensator: string;
  /** Why it ran: a side path, a failed join, a failed execution, … */
  readonly reason: CompensationReason;
  /** The undone action's place among the run's undoable successes, from 1: undone newest first. */
  readonly sequence: number;
}

/** One path the fuzzer ran. */
export interface ExploredFuzzPath {
  /** The workflow's name. */
  readonly workflow: string;
  /** The start it ran from. */
  readonly start: string;
  /** Its place in the workflow's run, from 0: with `seed`, what reproduces it. */
  readonly pathIndex: number;
  /** The run's seed. */
  readonly seed: number;
  /** The nodes the run visited, in order. */
  readonly visitedNodes: readonly string[];
  /** The compiled edges it took, as `edgeKey(edge)` texts. */
  readonly traversedEdges: readonly string[];
  /** How the run ended; `failed` when `execute` rejected. */
  readonly status: ExecutionStatus | "failed";
  /** The finish it reached. */
  readonly finish?: string;
  /** The code of the error a failed run rejected with. */
  readonly errorCode?: string;
  /**
   * The path gave its agents a file they refuse, by this limit of their `files`: the refusal is what it expects, so a
   * run that ends with it (`step.model-file-limit`) is no violation.
   */
  readonly refusedFile?: ModelFileLimit.MediaType | ModelFileLimit.MaxFileSize;
  /** The undos it ran, in the order they ended. */
  readonly compensations: readonly FuzzedCompensation[];
}

/** What can be wrong with a path or a workflow. */
export type GraphFuzzViolationCode =
  | "fuzz.compensation-order-violated"
  | "fuzz.dangling-compensation"
  | "fuzz.unexpected-runtime-error"
  | "fuzz.refused-file-read"
  | "fuzz.uncovered-edges";

/** One violation: where, and the seed and path index that reproduce it. */
export interface GraphFuzzViolation {
  /** What is wrong. */
  readonly code: GraphFuzzViolationCode;
  /** The workflow's name. */
  readonly workflow: string;
  /** The path it was found on; absent for the workflow as a whole (its coverage). */
  readonly pathIndex?: number;
  /** The run's seed: with `pathIndex`, what reproduces it. */
  readonly seed: number;
  /** What was found, for a person. */
  readonly message: string;
}

/** One workflow's coverage and paths. */
export interface WorkflowFuzzReport {
  /** The workflow's name. */
  readonly workflow: string;
  /** How many paths it ran. */
  readonly pathsRun: number;
  /** How many edges its compiled graph has. */
  readonly totalEdges: number;
  /** The edges some path took, as `edgeKey` texts. */
  readonly coveredEdges: readonly string[];
  /** The edges no path took. */
  readonly uncoveredEdges: readonly string[];
  /** Every path it ran, in order. */
  readonly paths: readonly ExploredFuzzPath[];
}

/** The whole run. */
export interface GraphFuzzReport {
  /** The seed every path ran with. */
  readonly seed: number;
  /** How many paths ran, over every workflow. */
  readonly totalPathsRun: number;
  /** Each fuzzed workflow's coverage and paths. */
  readonly workflows: readonly WorkflowFuzzReport[];
  /** Everything found wrong; empty when the run passed. */
  readonly violations: readonly GraphFuzzViolation[];
}
