// #1604: the lease contract against an in-memory lease store whose `markErased` keeps the tree's framework hold — an
// erased tree listed held for good, which no lift or cancel can clear.
import type { ExecutionTree } from "../../../src/infrastructure/execution-tree.repository.js";
import type { TreeKeys } from "../../../src/infrastructure/execution-erasure.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { treeKeyOf } from "../../../src/infrastructure/in-memory-database.js";
import { executionLeaseContract, StoreCapability } from "../../../src/testing/contracts/index.js";
import { inMemoryTarget } from "../../infrastructure/contracts/store-kinds.js";

/** Phase 2 of an erasure that marks the tree erased but writes its hold back. */
class HoldKeepingLeases extends InMemoryExecutionLeaseRepository {
  override async markErased(
    tree: ExecutionTree & Pick<TreeKeys, "ownerId" | "threadId">,
  ): Promise<boolean> {
    const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
    const hold = this.database.treeFences.get(key)?.hold;
    const isMarked = await super.markErased(tree);
    const row = this.database.treeFences.get(key);
    if (row !== undefined && hold !== undefined)
      this.database.treeFences.set(key, { ...row, hold });
    return isMarked;
  }
}

executionLeaseContract({
  ...inMemoryTarget(
    ({ storeClock, application, database }) =>
      new HoldKeepingLeases(storeClock, application, database),
  ),
  name: "a lease store whose erasure keeps the framework's hold",
  capabilities: [StoreCapability.EndedTreeMetadataGc],
});
