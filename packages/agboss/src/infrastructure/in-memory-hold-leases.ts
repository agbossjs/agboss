import type { NewStatusTransition } from "../turns/index.js";
import type {
  FrameworkHold,
  FrameworkHoldRequest,
  HeldTreePage,
  HeldTreeQuery,
} from "./execution-hold.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { InMemoryClusterMirror } from "./in-memory-cluster-mirror.js";
import {
  clearedInMemoryHold,
  heldInMemory,
  latchedInMemoryHoldLift,
  raisedInMemoryHold,
} from "./in-memory-hold-mark.js";
import type { StoreClock } from "./clock.js";

/**
 * The framework's hold of a tree on the in-memory lease store (#1458, ADR-0040): `raiseFrameworkHold`,
 * `clearFrameworkHold` and `listFrameworkHolds` over the tree-fence rows, the base of
 * `InMemoryExecutionLeaseRepository` (as the cluster mirror is) to keep that file under the line limit.
 */
export abstract class InMemoryHoldLeases extends InMemoryClusterMirror {
  protected abstract readonly clock: Pick<StoreClock, "now">;

  raiseFrameworkHold(
    tree: ExecutionTree,
    request: FrameworkHoldRequest,
    transition?: NewStatusTransition,
  ): Promise<FrameworkHold> {
    const now = this.clock.now().getTime();
    return Promise.resolve(
      raisedInMemoryHold(this.database, tree, {
        request,
        now,
        ...(transition ? { transition } : {}),
      }),
    );
  }

  latchHoldLift(tree: ExecutionTree): Promise<FrameworkHold | undefined> {
    return Promise.resolve(
      latchedInMemoryHoldLift(this.database, tree, this.clock.now().getTime()),
    );
  }

  clearFrameworkHold(tree: ExecutionTree, transition?: NewStatusTransition): Promise<void> {
    clearedInMemoryHold(this.database, tree, {
      now: this.clock.now().getTime(),
      ...(transition ? { transition } : {}),
    });
    return Promise.resolve();
  }

  listFrameworkHolds(query: HeldTreeQuery): Promise<HeldTreePage> {
    return Promise.resolve(heldInMemory(this.database, query));
  }
}
