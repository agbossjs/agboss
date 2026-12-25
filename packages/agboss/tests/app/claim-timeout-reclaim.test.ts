/**
 * #1897: a parent with two branches waits for a child in one of them, its lease yielded. As it gives that child up, the other branch
 * starts a step, which takes the lease back under the next token: the parent still holds its tree, so its child is withdrawn.
 */
import { describe, expect, it } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import { leasedGraphDeps } from "../../src/app/tree-ends.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import type { RemoteChildSite } from "../../src/flow/runtime/remote/remote-child.js";
import { lostToClaim } from "../../src/flow/runtime/remote/remote-claim.js";
import type { GraphDeps } from "../../src/graph/deps.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import type { ChildWithdrawalTarget } from "../../src/testing/contracts/child-withdrawal.contract.js";
import { withTarget } from "../../src/testing/contracts/instance-context.js";
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { LeaseGate } from "../../src/testing/leases.js";
import { seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { storeTargets } from "../infrastructure/contracts/store-kinds.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const CHILD = "child-1";

const targets = storeTargets<ChildWithdrawalTarget>(
  ({ clock, storeClock, application, database }) => ({
    childQueue: new InMemoryChildExecutionQueueRepository(clock, application, database),
    leases: new InMemoryExecutionLeaseRepository(storeClock, application, database),
  }),
  ({ clock, storeClock, application, connection }) => {
    const shared = connection();
    return {
      childQueue: new SqliteChildExecutionQueueRepository(shared, clock, application),
      leases: new SqliteExecutionLeaseRepository(shared, storeClock, application),
    };
  },
);

describe.each(targets)("#1897: a step of the parent as it gives its child up ($name)", (target) => {
  it(
    "takes the lease back: the child is withdrawn under the new token, and the parent goes on",
    withTarget(target, async ({ clock, first: { childQueue, leases } }) => {
      const gate = new LeaseGate();
      gate.close();
      const held = executionLeasesOf(leases, gate.clockOf(clock), NO_LOSS);
      const lease = await held.hold(TREE, undefined, TEST_TAKE);
      const tokenBefore = lease.storedToken;
      await childQueue.saveIfAbsent(
        queuedChild(CHILD, { ...TREE, placement: ChildPlacement.OtherWorker }),
      );
      const row = await childQueue.findByTenantIdAndExecutionId(TREE.tenantId, CHILD);
      if (row === undefined) throw new Error("the child is queued");
      const deps = asFixture<GraphDeps<string>>({
        pause: { checkpointer: {} },
        remoteChildren: {
          queue: childQueue,
          clock,
          claimTimeout: seconds(5),
          areLeasesBesideQueue: true,
        },
      });
      const { remoteChildren: children } = leasedGraphDeps(deps, lease);
      const site = asFixture<RemoteChildSite>({
        children,
        tenantId: TREE.tenantId,
        executionId: CHILD,
        workflow: "child-workflow",
        placement: ChildPlacement.OtherWorker,
      });
      const since = clock.now();
      await clock.advance(seconds(5));

      const wait = lease.yieldWhile(() =>
        lostToClaim(site, row, since, async () => {
          // the parent has confirmed its lease, and has not asked the store yet
          expect(lease.isYielded).toBe(true);
          (await lease.enterStep())();
          return false;
        }),
      );

      await expect(wait).rejects.toBeInstanceOf(StepError.ChildWorkerUnavailable);
      expect(lease.storedToken).toBeGreaterThan(tokenBefore ?? Infinity);
      expect(lease.signal.aborted).toBe(false);
      expect(await childQueue.findByTenantIdAndExecutionId(TREE.tenantId, CHILD)).toBeUndefined();
      await lease.release();
    }),
  );
});
