/**
 * Why a tree takes no payload write any more (#1689), `treeGoneOf` of the lease store: it was erased; its fence row is being
 * collected (the stores are asked whether they hold its data: called off when one does); or it was collected.
 */
export const TreeGone = {
  Erased: "erased",
  Collecting: "collecting",
  Collected: "collected",
} as const;
/** One of `TreeGone`. */
export type TreeGone = (typeof TreeGone)[keyof typeof TreeGone];

/**
 * What the id of an execution that never ran keeps as its last token (`closeUnusedExecutionId`): no lease ever has it, a store's
 * seed row of token 0 included, so it alone says that nothing ran under the id.
 */
export const CLOSED_UNUSED = -1;

/**
 * What the id of a root whose row left the queue, ended or withdrawn, keeps as its last token until the sweep removes its lease: no lease ever
 * has it. It says that the root is over, so a late save of it is never queued again.
 */
export const ROW_SWEPT = -2;

/** An execution by the id it was claimed under in its tenant: a root's, a child's or a recursion level's. */
export interface ClaimedExecution {
  readonly tenantId: string;
  readonly executionId: string;
}
