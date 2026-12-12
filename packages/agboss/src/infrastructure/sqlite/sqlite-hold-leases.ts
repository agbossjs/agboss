import type { DatabaseSync } from "node:sqlite";
import type { NewStatusTransition } from "../../turns/index.js";
import { lazyLoad, type StoreClock } from "../clock.js";
import type {
  PendingSteer,
  SteerClaim,
  SteerRecorded,
  SteerRecording,
} from "../execution-steer.js";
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
 * fenced method — the base of `SqliteExecutionLeaseRepository`, as the cluster mirror is — and an operator's
 * pending directive on the same rows (#1529, `recordSteer` … `clearSteer`): its module loaded with the first
 * steer, each operation then served again (the gate covers a method up to its first `await`, `sqlite-served.ts`)
 * in a `BEGIN IMMEDIATE` of its own.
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

  async recordSteer(tree: ExecutionTree, recording: SteerRecording): Promise<SteerRecorded> {
    const { recordedSqliteSteer } = await steers();
    const now = this.clock.now().getTime();
    return this.#served((database) => recordedSqliteSteer(database, tree, recording, now));
  }

  async pendingSteerOf(tree: ExecutionTree): Promise<PendingSteer | undefined> {
    const { sqliteSteerOf } = await steers();
    return this.connection.serve(() => sqliteSteerOf(this.connection.database, tree));
  }

  async claimSteer(
    tree: ExecutionTree,
    steerId: string,
    claimKey: string,
  ): Promise<SteerClaim | undefined> {
    const { claimedSqliteSteer } = await steers();
    return this.#served((database) => claimedSqliteSteer(database, tree, steerId, claimKey));
  }

  async clearSteer(tree: ExecutionTree, steerId: string): Promise<PendingSteer | undefined> {
    const { clearedSqliteSteer } = await steers();
    return this.#served((database) => clearedSqliteSteer(database, tree, steerId));
  }

  /** `work` in a `BEGIN IMMEDIATE` of its own, served again after the module's `await`. */
  #served<TValue>(work: (database: DatabaseSync) => TValue): Promise<Awaited<TValue>> {
    return this.connection.serve(() =>
      this.connection.transaction(() => work(this.connection.database)),
    );
  }
}

/** The steer's module (#1529). */
const steers = () => lazyLoad(import("./sqlite-steer.js"));

sqliteImplementation(SqliteHoldLeases);
