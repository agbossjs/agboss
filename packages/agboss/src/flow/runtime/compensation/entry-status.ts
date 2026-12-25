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
