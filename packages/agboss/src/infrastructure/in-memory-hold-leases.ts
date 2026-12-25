import { begunInMemoryUndo, finishedInMemoryUndo } from "./in-memory-undo.js";
import type { BeginUndoAnswer, UndoLease, UndoRequest } from "./execution-undo.js";
import type { NewStatusTransition } from "../turns/index.js";
import type {
  FrameworkHold,
  FrameworkHoldRequest,
  HeldTreePage,
  HeldTreeQuery,
  HoldActionPlan,
} from "./execution-hold.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { InMemoryClusterMirror } from "./in-memory-cluster-mirror.js";
import {
  clearedInMemoryHold,
  heldInMemory,
  latchedInMemoryHoldLift,
  plannedInMemoryHoldAction,
  raisedInMemoryHold,
} from "./in-memory-hold-mark.js";
import { dueHoldActionsIn } from "./in-memory-due-holds.js";
import type { DemandQuery } from "./wake-demand.js";
import { waitingPageIn } from "./in-memory-wake-queues.js";
import type {
  RefusedWork,
  WaitingKind,
  WaitingPage,
  WakeRefusal,
  WakeRow,
} from "./wake-refusals.js";
import { refusedIn, refusedWorkIn, sweptRefusalsIn, versionIn } from "./in-memory-wake-refusals.js";
import { lazyLoad, type StoreClock } from "./clock.js";
import type { PendingSteer, SteerClaim, SteerRecorded, SteerRecording } from "./execution-steer.js";

/** The steer's module (#1529): loaded with the first steer, each operation one synchronous step after it. */
const steers = () => lazyLoad(import("./in-memory-steer.js"));

/**
 * The framework's hold of a tree on the in-memory lease store (#1458, ADR-0040): `raiseFrameworkHold`,
 * `clearFrameworkHold` and `listFrameworkHolds` over the tree-fence rows, the base of
 * `InMemoryExecutionLeaseRepository` (as the cluster mirror is) to keep that file under the line limit —
 * and an operator's pending directive on the same rows (#1529, `recordSteer` … `clearSteer`).
 */
export abstract class InMemoryHoldLeases extends InMemoryClusterMirror {
  protected abstract readonly clock: Pick<StoreClock, "now">;

  async raiseFrameworkHold(
    tree: ExecutionTree,
    request: FrameworkHoldRequest,
    transition?: NewStatusTransition,
  ): Promise<FrameworkHold> {
    const now = this.clock.now().getTime();
    return raisedInMemoryHold(this.database, tree, {
      request,
      now,
      ...(transition ? { transition } : {}),
    });
  }

  async latchHoldLift(tree: ExecutionTree, holdEpoch?: number): Promise<FrameworkHold | undefined> {
    return latchedInMemoryHoldLift(this.database, tree, this.clock.now().getTime(), holdEpoch);
  }

  async clearFrameworkHold(
    tree: ExecutionTree,
    transition?: NewStatusTransition,
    holdEpoch?: number,
  ): Promise<void> {
    clearedInMemoryHold(this.database, tree, {
      now: this.clock.now().getTime(),
      holdEpoch,
      ...(transition ? { transition } : {}),
    });
  }

  async beginUndo(
    tree: ExecutionTree,
    lease: UndoLease,
    request: UndoRequest,
  ): Promise<BeginUndoAnswer> {
    return begunInMemoryUndo(this.database, tree, { lease, request, now: this.clock.now() });
  }

  async finishUndo(tree: ExecutionTree, lease: UndoLease, undoId: string): Promise<boolean> {
    return finishedInMemoryUndo(this.database, tree, { lease, undoId, now: this.clock.now() });
  }

  listFrameworkHolds(query: HeldTreeQuery): Promise<HeldTreePage> {
    return Promise.resolve(heldInMemory(this.database, query));
  }

  override async planHoldAction(tree: ExecutionTree, plan: HoldActionPlan): Promise<void> {
    plannedInMemoryHoldAction(this.database, tree, plan);
  }

  override async countDueHoldActions(query: DemandQuery = {}): Promise<number> {
    return dueHoldActionsIn(this.database, this.clock.now(), query);
  }

  override async wakeVersionOf(row: WakeRow): Promise<string | undefined> {
    return versionIn(this.database, row);
  }

  override async refuseWake(refusal: WakeRefusal): Promise<boolean> {
    return refusedIn(this.database, refusal, this.clock.now());
  }

  override async findWaitingRows(
    kind: WaitingKind,
    page: {
      readonly query: DemandQuery;
      readonly limit: number;
      readonly after?: string | undefined;
    },
  ): Promise<WaitingPage> {
    return waitingPageIn(this.database, kind, this.clock.now(), page);
  }

  override async countRefusedWork(): Promise<readonly RefusedWork[]> {
    return refusedWorkIn(this.database, this.clock.now());
  }

  override async sweepWakeRefusals(): Promise<number> {
    return sweptRefusalsIn(this.database);
  }

  async recordSteer(tree: ExecutionTree, recording: SteerRecording): Promise<SteerRecorded> {
    const { recordedInMemorySteer } = await steers();
    return recordedInMemorySteer(this.database, tree, recording, this.clock.now().getTime());
  }

  async pendingSteerOf(tree: ExecutionTree): Promise<PendingSteer | undefined> {
    return (await steers()).inMemorySteerOf(this.database, tree);
  }

  async claimSteer(
    tree: ExecutionTree,
    steerId: string,
    claimKey: string,
  ): Promise<SteerClaim | undefined> {
    return (await steers()).claimedInMemorySteer(this.database, tree, steerId, claimKey);
  }

  async clearSteer(tree: ExecutionTree, steerId: string): Promise<PendingSteer | undefined> {
    return (await steers()).clearedInMemorySteer(this.database, tree, steerId);
  }
}
