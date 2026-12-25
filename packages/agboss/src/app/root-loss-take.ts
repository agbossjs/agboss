import { errorRecordOf } from "../core/error-record.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { AppDeps } from "./app-deps.js";

/**
 * What every take of a root's lease does after an instance that was lost holding it (#1850): the undoable steps it had under
 * way are written down first (`compensation/root-losses.ts`). A loss that cannot be written gives no lease: it runs out, and
 * the next take is told again.
 */
export const rootLossOf =
  (deps: AppDeps) =>
  async (tree: ExecutionTree, isUnreadable: boolean): Promise<void> => {
    const [{ canUnwind }, { rootLossKept }] = await Promise.all([
      lazyLoad(import("./compensation/root-unwind.js")),
      lazyLoad(import("./compensation/root-losses.js")),
    ]);
    if (!canUnwind(deps)) return;
    try {
      await rootLossKept(deps, tree, isUnreadable);
    } catch (error) {
      deps.log.warn(
        "execution.undo-not-kept",
        `the instance that held execution ${tree.rootExecutionId} was lost and that could not be written down (${errorRecordOf(error).code}): the execution waits until its lease runs out once more`,
        { executionId: tree.rootExecutionId, tenantId: tree.tenantId },
      );
      throw error;
    }
  };

/** The answer of an instance's part that takes queued children's leases only: each of those takes gives its own (`takeChildLease`). */
export const childLossesOnly = ({ rootExecutionId }: ExecutionTree): Promise<void> =>
  Promise.reject(
    new TypeError(
      `the lease of ${rootExecutionId} was lost, and this taker cannot write that down`,
    ),
  );

/**
 * The answer of a look over the trees of any workflow: by the workflow of the tree's record. A tree of a workflow this build
 * does not have gives no lease: it runs out, and the next take is told again.
 */
export const lossOfAnyRoot =
  (
    records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">,
    depsOf: (workflow: string) => AppDeps | undefined,
  ) =>
  async (tree: ExecutionTree, isUnreadable: boolean): Promise<void> => {
    const record = await records.findByTenantIdAndRunId(tree.tenantId, tree.rootExecutionId);
    const deps = record === undefined ? undefined : depsOf(record.workflow);
    if (deps === undefined)
      throw new Error(`no workflow of this build knows what execution ${tree.rootExecutionId} ran`);
    await rootLossOf(deps)(tree, isUnreadable);
  };
