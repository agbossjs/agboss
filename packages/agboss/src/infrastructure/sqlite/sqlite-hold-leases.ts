import type { NewStatusTransition } from "../../turns/index.js";
import type { StoreClock } from "../clock.js";
import type {
  FrameworkHold,
  FrameworkHoldRequest,
  HeldTreePage,
  HeldTreeQuery,
} from "../execution-hold.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import { SqliteClusterMirror } from "./sqlite-cluster-mirror.js";
import { sqliteImplementation } from "./sqlite-connection.js";
import {
  clearedHoldOn,
  heldTreesOf,
  latchedHoldLiftOn,
  raisedHoldOn,
} from "./sqlite-framework-hold.js";

/**
 * The framework's hold of a tree on the SQLite lease store (#1458, ADR-0040): `raiseFrameworkHold`,
 * `clearFrameworkHold` and `listFrameworkHolds` over the tree-fence rows, each one `BEGIN IMMEDIATE` like every
 * fenced method — the base of `SqliteExecutionLeaseRepository`, as the cluster mirror is.
 */
export abstract class SqliteHoldLeases extends SqliteClusterMirror {
  protected abstract readonly clock: Pick<StoreClock, "now">;

  raiseFrameworkHold(
    tree: ExecutionTree,
    request: FrameworkHoldRequest,
    transition?: NewStatusTransition,
  ): Promise<FrameworkHold> {
    return Promise.resolve(
      raisedHoldOn(this.connection, tree, { request, now: this.clock.now().getTime(), transition }),
    );
  }

  latchHoldLift(tree: ExecutionTree): Promise<FrameworkHold | undefined> {
    return Promise.resolve(latchedHoldLiftOn(this.connection, tree, this.clock.now().getTime()));
  }

  clearFrameworkHold(tree: ExecutionTree, transition?: NewStatusTransition): Promise<void> {
    clearedHoldOn(this.connection, tree, { now: this.clock.now().getTime(), transition });
    return Promise.resolve();
  }

  listFrameworkHolds(query: HeldTreeQuery): Promise<HeldTreePage> {
    return Promise.resolve(heldTreesOf(this.connection.database, query));
  }
}

sqliteImplementation(SqliteHoldLeases);
