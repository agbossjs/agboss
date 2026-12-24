import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import type { ChildClaimEligibility } from "../../../src/infrastructure/child-claim.js";
import type { ApplicationContext } from "../../../src/flow/context/application-context.js";
import type { Clock, StoreClock } from "../../../src/infrastructure/clock.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import {
  treeKeyOf,
  type InMemoryDatabase,
} from "../../../src/infrastructure/in-memory-database.js";
import { levelKeyOf } from "../../../src/infrastructure/in-memory-queue-levels.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { QueuedChildExecution } from "../../../src/infrastructure/queued-child-execution.js";
import type { QueuedRootExecution } from "../../../src/infrastructure/root-execution-queue.repository.js";
import {
  CLAIM_CHARGE,
  ROOT_LEVEL,
  type QueueClaimFairness,
} from "../../../src/infrastructure/tenant-fairness.js";

/** Queues that are wrong in a mark, a give-back, a level or the retention (#1616, second review): fixtures of `wrong-queues.test.ts`. */

/** An in-memory root queue that reads and rewrites its own rows. */
abstract class OwnRows extends InMemoryRootExecutionQueueRepository {
  constructor(
    clock: Pick<StoreClock, "now">,
    application: ApplicationContext,
    protected readonly rows: InMemoryDatabase,
  ) {
    super(clock, application, rows);
  }

  protected row(tenantId: string, executionId: string): QueuedRootExecution | undefined {
    return this.rows.rootQueue.get(treeKeyOf(tenantId, executionId));
  }

  protected change(tenantId: string, executionId: string, to: Partial<QueuedRootExecution>): void {
    const row = this.row(tenantId, executionId);
    if (row !== undefined)
      this.rows.rootQueue.set(treeKeyOf(tenantId, executionId), { ...row, ...to });
  }
}

/** Marks a `running` row alone: a paused root that an answer resumed never leaves its place to its child. */
export class RunningOnlyRoots extends OwnRows {
  override async markWaitingForChildren(
    ...[tenantId, executionId, isWaiting, leaseToken]: [string, string, boolean, number]
  ): Promise<boolean> {
    if (this.row(tenantId, executionId)?.status !== ExecutionRecordStatus.Running) return false;
    return super.markWaitingForChildren(tenantId, executionId, isWaiting, leaseToken);
  }
}

/** Takes every mark, whichever lease it was made under. */
export class UnfencedRoots extends OwnRows {
  override markWaitingForChildren(
    tenantId: string,
    executionId: string,
    isWaiting: boolean,
  ): Promise<boolean> {
    const status = this.row(tenantId, executionId)?.status;
    if (status !== ExecutionRecordStatus.Running && status !== ExecutionRecordStatus.Paused)
      return Promise.resolve(false);
    this.change(tenantId, executionId, { isWaiting: isWaiting ? true : undefined });
    return Promise.resolve(true);
  }
}

/** Leaves the mark on the row that ended or paused. */
export class StickyMarkRoots extends OwnRows {
  override async completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    const isWaiting = this.row(tenantId, executionId)?.isWaiting;
    const isEnded = await super.completeByTenantIdAndExecutionId(tenantId, executionId, status);
    if (isEnded) this.change(tenantId, executionId, { isWaiting });
    return isEnded;
  }
}

/** Gives back a whole claim, whatever the claim was charged. */
export class WholeChargeRoots extends OwnRows {
  override async requeueIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
  ): Promise<boolean> {
    const charge = this.row(tenantId, executionId)?.fairCharge;
    const isBack = await super.requeueIfClaimed(tenantId, executionId, claimedAt);
    const tenants = this.rows.queueLevels.get(levelKeyOf(ROOT_LEVEL))?.tenants;
    const state = tenants?.get(tenantId);
    if (isBack && state !== undefined && charge !== undefined)
      tenants?.set(tenantId, {
        ...state,
        virtualTime: state.virtualTime + charge - CLAIM_CHARGE,
      });
    return isBack;
  }
}

/** Its retention deletes the state of every tenant, also of one that is ahead of the others. */
export class PruneAllRoots extends OwnRows {
  override async deleteExpiredBefore(cutoff: Date): Promise<number> {
    const count = await super.deleteExpiredBefore(cutoff);
    for (const { tenants } of this.rows.queueLevels.values()) tenants.clear();
    return count;
  }
}

/** Looks at the deepest queued level alone when there is a cap: a tenant at its cap hides the shallower rows of the others. */
export class DeepestLevelChildren extends InMemoryChildExecutionQueueRepository {
  constructor(
    clock: Clock,
    application: ApplicationContext,
    private readonly rows: InMemoryDatabase,
  ) {
    super(clock, application, rows);
  }

  override async claimFirstByStatusQueuedOrderByDepthDesc(
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<QueuedChildExecution | undefined> {
    const queued = [...this.rows.childQueue].filter(
      ([, child]) => child.status === ExecutionRecordStatus.Queued,
    );
    const deepest = Math.max(0, ...queued.map(([, child]) => child.depth));
    const hidden =
      fairness?.maxConcurrentPerTenant === undefined
        ? []
        : queued.filter(([, child]) => child.depth < deepest);
    for (const [key] of hidden) this.rows.childQueue.delete(key);
    const claimed = await super.claimFirstByStatusQueuedOrderByDepthDesc(eligibility, fairness);
    for (const [key, child] of hidden) this.rows.childQueue.set(key, child);
    return claimed;
  }
}
