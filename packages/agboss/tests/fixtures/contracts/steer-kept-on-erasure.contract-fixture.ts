// #1597: the lease contract against an in-memory lease store whose `markErased` keeps the tree's pending directive
// (#1529) — the operator's free text outliving the erasure that should take it.
import type { ExecutionTree } from "../../../src/infrastructure/execution-tree.repository.js";
import type { TreeKeys } from "../../../src/infrastructure/execution-erasure.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { treeKeyOf } from "../../../src/infrastructure/in-memory-database.js";
import { executionLeaseContract, StoreCapability } from "../../../src/testing/contracts/index.js";
import { inMemoryTarget } from "../../infrastructure/contracts/store-kinds.js";

/** Phase 2 of an erasure that marks the tree erased but writes its pending directive back. */
class SteerKeepingLeases extends InMemoryExecutionLeaseRepository {
  override async markErased(
    tree: ExecutionTree & Pick<TreeKeys, "ownerId" | "threadId">,
  ): Promise<boolean> {
    const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
    const pendingSteer = this.database.treeFences.get(key)?.pendingSteer;
    const isMarked = await super.markErased(tree);
    const row = this.database.treeFences.get(key);
    if (row !== undefined && pendingSteer !== undefined)
      this.database.treeFences.set(key, { ...row, pendingSteer });
    return isMarked;
  }
}

executionLeaseContract({
  ...inMemoryTarget(
    ({ storeClock, application, database }) =>
      new SteerKeepingLeases(storeClock, application, database),
  ),
  name: "a lease store whose erasure keeps the pending directive",
  capabilities: [StoreCapability.EndedTreeMetadataGc],
});
