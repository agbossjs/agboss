import { begunSqliteUndo, finishedSqliteUndo } from "./sqlite-undo.js";
import type { BeginUndoAnswer, UndoLease, UndoRequest } from "../execution-undo.js";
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
  HoldActionPlan,
} from "../execution-hold.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { DemandQuery } from "../wake-demand.js";
import type {
  RefusedWork,
  WaitingKind,
  WaitingPage,
  WakeRefusal,
  WakeRow,
} from "../wake-refusals.js";
import {
  refusedOn,
  refusedWorkOn,
  sweptRefusalsOn,
  wakeVersionOn,
} from "./sqlite-wake-refusals.js";
import { SqliteClusterMirror } from "./sqlite-cluster-mirror.js";
import { sqliteImplementation } from "./sqlite-connection.js";
import {
  clearedHoldOn,
  latchedHoldLiftOn,
  plannedHoldActionOn,
  raisedHoldOn,
} from "./sqlite-framework-hold.js";
import { heldTreesOf } from "./sqlite-held-trees.js";
import { waitingPageOf } from "./sqlite-wake-queues.js";
import { dueHoldActionsOf } from "./sqlite-wake-demand.js";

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

  async raiseFrameworkHold(
    tree: ExecutionTree,
    request: FrameworkHoldRequest,
    transition?: NewStatusTransition,
  ): Promise<FrameworkHold> {
    return raisedHoldOn(this.connection, tree, {
      request,
      now: this.clock.now().getTime(),
      transition,
    });
  }

  async latchHoldLift(tree: ExecutionTree, holdEpoch?: number): Promise<FrameworkHold | undefined> {
    return latchedHoldLiftOn(this.connection, tree, this.clock.now().getTime(), holdEpoch);
  }

  async clearFrameworkHold(
    tree: ExecutionTree,
    transition?: NewStatusTransition,
    holdEpoch?: number,
  ): Promise<void> {
    clearedHoldOn(this.connection, tree, {
      now: this.clock.now().getTime(),
      transition,
      holdEpoch,
    });
  }

  async beginUndo(
    tree: ExecutionTree,
    lease: UndoLease,
    request: UndoRequest,
  ): Promise<BeginUndoAnswer> {
    const now = this.clock.now().getTime();
    return begunSqliteUndo(this.connection, tree, { lease, request, now });
  }

  async finishUndo(tree: ExecutionTree, lease: UndoLease, undoId: string): Promise<boolean> {
    const now = this.clock.now().getTime();
    return finishedSqliteUndo(this.connection, tree, { lease, undoId, now });
  }

  listFrameworkHolds(query: HeldTreeQuery): Promise<HeldTreePage> {
    return Promise.resolve(heldTreesOf(this.connection.database, query));
  }

  override async planHoldAction(tree: ExecutionTree, plan: HoldActionPlan): Promise<void> {
    plannedHoldActionOn(this.connection, tree, plan);
  }

  override async countDueHoldActions(query?: DemandQuery): Promise<number> {
    return dueHoldActionsOf(this.connection.database, this.clock.now().getTime(), query);
  }

  override async wakeVersionOf(row: WakeRow): Promise<string | undefined> {
    return wakeVersionOn(this.connection.database, row);
  }

  override async refuseWake(refusal: WakeRefusal): Promise<boolean> {
    const now = this.clock.now().getTime();
    return this.connection.transaction(() => refusedOn(this.connection.database, refusal, now));
  }

  override async findWaitingRows(
    kind: WaitingKind,
    page: {
      readonly query: DemandQuery;
      readonly limit: number;
      readonly after?: string | undefined;
    },
  ): Promise<WaitingPage> {
    return waitingPageOf(this.connection.database, kind, this.clock.now().getTime(), page);
  }

  override async countRefusedWork(): Promise<readonly RefusedWork[]> {
    return refusedWorkOn(this.connection.database, this.clock.now().getTime());
  }

  override async sweepWakeRefusals(): Promise<number> {
    return this.connection.transaction(() => sweptRefusalsOn(this.connection.database));
  }

  async recordSteer(tree: ExecutionTree, recording: SteerRecording): Promise<SteerRecorded> {
    const { recordedSqliteSteer } = await steers();
    const now = this.clock.now().getTime();
    return this.connection.serve(() =>
      this.connection.transaction(() =>
        recordedSqliteSteer(this.connection.database, tree, recording, now),
      ),
    );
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
    return this.connection.serve(() =>
      this.connection.transaction(() =>
        claimedSqliteSteer(this.connection.database, tree, steerId, claimKey),
      ),
    );
  }

  async clearSteer(tree: ExecutionTree, steerId: string): Promise<PendingSteer | undefined> {
    const { clearedSqliteSteer } = await steers();
    return this.connection.serve(() =>
      this.connection.transaction(() =>
        clearedSqliteSteer(this.connection.database, tree, steerId),
      ),
    );
  }
}

/** The steer's module (#1529). */
const steers = () => lazyLoad(import("./sqlite-steer.js"));

sqliteImplementation(SqliteHoldLeases);
