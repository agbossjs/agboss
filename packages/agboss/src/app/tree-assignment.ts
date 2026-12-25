import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../infrastructure/execution-tree.repository.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../infrastructure/root-execution-queue.repository.js";

/**
 * What an execution tree is pinned to (#1665, ADR-0048), kept with the tree itself: the experiment's arm it counts for, and the
 * profile or the build it runs on. Written once, when the root begins, and gone with the tree's keys (`forgetTree`, an erasure) —
 * so a tree that waits longer than its queue row is kept still goes on where it started.
 */
export interface TreeAssignment {
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
  readonly targetProfile?: string | undefined;
  readonly targetBuildId?: string | undefined;
}

/** The reserved tree key of the assignment: `@agboss/` tree keys belong to the framework. */
export const ASSIGNMENT_KEY = "@agboss/experiment-assignment";

const FIELDS = ["experimentId", "variantId", "targetProfile", "targetBuildId"] as const;

/** The fields of `from` that say something; `undefined` when none does. */
function assignmentIn(from: object | null | undefined): TreeAssignment | undefined {
  const found = FIELDS.flatMap((field) => {
    const value: unknown = Reflect.get(from ?? {}, field);
    return typeof value === "string" ? [[field, value] as const] : [];
  });
  return found.length === 0 ? undefined : Object.fromEntries(found);
}

/**
 * What a queued child of the tree adds to its `entryKey`, the name a claim is matched by: a child of a pinned tree is known to the
 * workers that may run it alone — those of its build, those that can build its profile —, in every store, with no column of its own.
 */
export const pinSuffixOf = (pin: TreeAssignment | undefined): string =>
  `${pin?.targetBuildId === undefined ? "" : `@build:${pin.targetBuildId}`}${
    pin?.targetProfile === undefined ? "" : `@profile:${pin.targetProfile}`
  }`;

/** Keeps the assignment with the tree, once: the first one stands. Nothing to keep = nothing written. */
export async function keptAssignment(
  trees: Pick<ExecutionTreeRepository, "saveIfAbsentInTree">,
  tree: ExecutionTree,
  assignment: TreeAssignment | QueuedRootExecution,
): Promise<void> {
  const kept = assignmentIn(assignment);
  if (kept !== undefined) await trees.saveIfAbsentInTree(tree, ASSIGNMENT_KEY, { ...kept });
}

/** The tree's assignment: its own key, else — its root died before it was written, or has not begun — its queue row's. */
export async function assignmentOf(
  trees: Pick<ExecutionTreeRepository, "findByIdInTree">,
  rootQueue: Pick<RootExecutionQueueRepository, "findByTenantIdAndExecutionId">,
  tree: ExecutionTree,
): Promise<TreeAssignment | undefined> {
  const kept = await trees.findByIdInTree(tree, ASSIGNMENT_KEY);
  if (typeof kept === "object") return assignmentIn(kept);
  return assignmentIn(
    await rootQueue.findByTenantIdAndExecutionId(tree.tenantId, tree.rootExecutionId),
  );
}
