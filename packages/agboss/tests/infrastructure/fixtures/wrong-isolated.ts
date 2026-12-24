import type { ApplicationContext } from "../../../src/flow/context/application-context.js";
import type { ChildClaimEligibility } from "../../../src/infrastructure/child-claim.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import type { Clock } from "../../../src/infrastructure/clock.js";
import type { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { levelKeyOf } from "../../../src/infrastructure/in-memory-queue-levels.js";
import type { QueuedChildExecution } from "../../../src/infrastructure/queued-child-execution.js";
import type { QueueClaimFairness } from "../../../src/infrastructure/tenant-fairness.js";

/** Child queues that are wrong for their `IsolatedWorker` children alone (#1616, review of round 4): fixtures of `wrong-isolated.test.ts`. */

/** Cuts the queued rows to the limit as they came, and puts the tenants' turns on what is left. */
export class CutBeforeTurnsChildren extends InMemoryChildExecutionQueueRepository {
  override async findQueuedIsolatedWorkerChildren(
    limit: number,
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<readonly QueuedChildExecution[]> {
    const oldest = await super.findQueuedIsolatedWorkerChildren(limit, eligibility);
    if (fairness === undefined) return oldest;
    const kept = new Set(oldest.map(({ executionId }) => executionId));
    const turns = await super.findQueuedIsolatedWorkerChildren(Infinity, eligibility, fairness);
    return turns.filter(({ executionId }) => kept.has(executionId));
  }
}

/** Charges the tenant of a child claimed by its id, and leaves the virtual time of its depth where it was. */
export class StandingDepthChildren extends InMemoryChildExecutionQueueRepository {
  constructor(
    clock: Clock,
    application: ApplicationContext,
    private readonly rows: InMemoryDatabase,
  ) {
    super(clock, application, rows);
  }

  override async claimIsolatedWorkerByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    eligibility?: ChildClaimEligibility,
    fairness?: QueueClaimFairness,
  ): Promise<QueuedChildExecution | undefined> {
    const before = new Map(this.rows.queueLevels);
    const claimed = await super.claimIsolatedWorkerByTenantIdAndExecutionId(
      tenantId,
      executionId,
      eligibility,
      fairness,
    );
    if (claimed === undefined) return undefined;
    const key = levelKeyOf({ queue: "child", depth: claimed.depth });
    const level = this.rows.queueLevels.get(key);
    if (level !== undefined)
      this.rows.queueLevels.set(key, {
        ...level,
        systemTime: before.get(key)?.systemTime ?? 0,
      });
    return claimed;
  }
}
