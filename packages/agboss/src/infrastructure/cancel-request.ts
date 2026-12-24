import type { NewStatusTransition } from "../turns/index.js";
import type { ExecutionTree } from "./execution-tree.repository.js";

/** The arguments of `requestCancel`, in order: what an implementation declares in one line. */
export type CancelRequestArgs = [
  tree: ExecutionTree,
  transition?: NewStatusTransition,
  options?: CancelRequestOptions,
];

/** What binds a cancel request to the tree's state (#1552). */
export interface CancelRequestOptions {
  /**
   * Set the durable cancel mark only while the tree is held at exactly this `holdEpoch` with no lift latched
   * (`hold_reason IS NOT NULL AND lift_at IS NULL AND hold_epoch = expectedHoldEpoch`); otherwise nothing is written.
   */
  readonly expectedHoldEpoch?: number | undefined;
}
