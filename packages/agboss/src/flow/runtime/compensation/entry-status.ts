import { seconds, type Milliseconds } from "../../../units/index.js";
import type { RuntimeNode } from "../graph-model.js";
import { ComponentKind } from "../records.js";

/** The default bound of an automatic undo action (`@Application({ compensationTimeout })`). */
export const COMPENSATION_TIMEOUT: Milliseconds = seconds(15);

/** Why an undo action ran. */
export enum CompensationReason {
  /** An `.onError` side path ran it, as `agboss check` requires. */
  SidePath = "side-path",
  /** A join failed after some of its branches finished: their undo ran before `.onError`. */
  JoinFailed = "join-failed",
  /** A quorum join went on without a branch that had already completed: its undo ran at the join (#1281). */
  QuorumExcluded = "quorum-excluded",
  /**
   * A plain step failed and its `.onError` took it: what its finished children left open was undone before
   * the side path ran (#1281, D8) — the side path cannot name a child's own undo.
   */
  StepFailed = "step-failed",
  /** The execution failed without a finish (an uncaught failure or limit). */
  ExecutionFailed = "execution-failed",
  /** The execution was cancelled (`app.cancel`). */
  ExecutionCancelled = "execution-cancelled",
}

/** How an undo action ended. */
export enum CompensationStatus {
  /** It returned: the step it undoes is undone. */
  Compensated = "compensated",
  /** It threw: the step it undoes may still hold its side effect. */
  Failed = "failed",
  /** It did not run: everything it would undo is another step's or another execution's (#1621, `CompensationRecord.skipped`). */
  Skipped = "skipped",
}

/** Where an entry of the `compensations` channel stands. */
export enum CompensationEntryStatus {
  /** The action succeeded and nothing committed or undid it yet. */
  Open = "open",
  /** Its committing action succeeded, or a finish was reached: nothing undoes it any more. */
  Committed = "committed",
  /** Its undo action ran, or was skipped (`undo` says how). */
  Closed = "closed",
}

/** `CompensationEntry.compensator` of a step whose action declares no undo (#1621): no action has this name. */
export const NO_UNDO = "";

/** Whether a graph has an action that declares its undo: only then can its executions open an entry. */
export const hasUndoableActions = (graph: {
  readonly nodes: ReadonlyMap<string, Pick<RuntimeNode, "declaration">>;
}): boolean =>
  [...graph.nodes.values()].some(
    ({ declaration }) =>
      declaration.kind === ComponentKind.Action && declaration.options.compensateWith !== undefined,
  );
