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

/** An execution by the id it was claimed under in its tenant: a root's, a child's or a recursion level's. */
export interface ClaimedExecution {
  readonly tenantId: string;
  readonly executionId: string;
}
