// #1604: the lease contract against an in-memory lease store whose `requestPause` does not look at `erasedAt` — the
// operator's free-text reason written back onto a tree already erased, as SQLite's did before #1604.
import type { InterruptMode } from "../../../src/app/interrupt-types.js";
import type { NewStatusTransition } from "../../../src/turns/index.js";
import type { ExecutionTree } from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { treeKeyOf } from "../../../src/infrastructure/in-memory-database.js";
import { executionLeaseContract, StoreCapability } from "../../../src/testing/contracts/index.js";
import { inMemoryTarget } from "../../infrastructure/contracts/store-kinds.js";

/** A pause that writes its reason whether the tree was erased or not. */
class ReasonAfterErasureLeases extends InMemoryExecutionLeaseRepository {
  override async requestPause(
    tree: ExecutionTree,
    request: { readonly mode: InterruptMode; readonly reason?: string | undefined },
    transition?: NewStatusTransition,
  ): Promise<void> {
    const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
    const erasedAt = this.database.treeFences.get(key)?.erasedAt;
    const row = this.database.treeFences.get(key);
    if (row !== undefined) {
      const { erasedAt: _erased, ...unerased } = row;
      this.database.treeFences.set(key, unerased);
    }
    await super.requestPause(tree, request, transition);
    const written = this.database.treeFences.get(key);
    if (written !== undefined && erasedAt !== undefined)
      this.database.treeFences.set(key, { ...written, erasedAt });
  }
}

executionLeaseContract({
  ...inMemoryTarget(
    ({ storeClock, application, database }) =>
      new ReasonAfterErasureLeases(storeClock, application, database),
  ),
  name: "a lease store whose pause writes its reason onto an erased tree",
  capabilities: [StoreCapability.EndedTreeMetadataGc],
});
