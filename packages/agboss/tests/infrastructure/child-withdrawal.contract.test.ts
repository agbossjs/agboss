/**
 * #1897: the cases of a child's withdrawal under its parent's lease, on the core's in-memory and SQLite stores; and the stores that are
 * wrong the way a first try is, each refused by the cases that name its fault.
 */
import { describe, expect, it } from "vitest";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import type { WithdrawalLease } from "../../src/infrastructure/child-execution-queue.repository.js";
import { refusedUnlessHeld } from "../../src/infrastructure/child-withdrawal.js";
import { treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { isInMemoryLeaseHeld } from "../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import {
  CHILD_WITHDRAWAL_CASES,
  childWithdrawalContract,
  type ChildWithdrawalTarget,
} from "../../src/testing/contracts/child-withdrawal.contract.js";
import { withTarget } from "../../src/testing/contracts/instance-context.js";
import { inMemoryTarget, storeTargets, type InstanceSeam } from "./contracts/store-kinds.js";

const leasesOf = ({ storeClock, application, database }: InstanceSeam) =>
  new InMemoryExecutionLeaseRepository(storeClock, application, database);

for (const target of storeTargets<ChildWithdrawalTarget>(
  (seam) => ({
    childQueue: new InMemoryChildExecutionQueueRepository(
      seam.clock,
      seam.application,
      seam.database,
    ),
    leases: leasesOf(seam),
  }),
  ({ clock, storeClock, application, connection }) => {
    const shared = connection();
    return {
      childQueue: new SqliteChildExecutionQueueRepository(shared, clock, application),
      leases: new SqliteExecutionLeaseRepository(shared, storeClock, application),
    };
  },
))
  childWithdrawalContract(target);

/** A store of 0.1.3: it knows no lease. */
class TokenIgnored extends InMemoryChildExecutionQueueRepository {
  override withdrawByTenantIdAndExecutionIdIfQueued(
    tenantId: string,
    executionId: string,
  ): Promise<boolean> {
    return super.withdrawByTenantIdAndExecutionIdIfQueued(tenantId, executionId);
  }
}

/** Reads the lease, and withdraws in a statement of its own. */
const checkedApart = (seam: InstanceSeam) =>
  new (class extends InMemoryChildExecutionQueueRepository {
    override async withdrawByTenantIdAndExecutionIdIfQueued(
      tenantId: string,
      executionId: string,
      lease?: WithdrawalLease,
    ): Promise<boolean> {
      if (lease !== undefined) {
        const { leaseExecutionId, token } = lease;
        const isHeld = isInMemoryLeaseHeld(seam.database, seam.storeClock, {
          tenantId,
          leaseExecutionId,
          token,
        });
        const row = seam.database.executionLeases.get(treeKeyOf(tenantId, leaseExecutionId));
        refusedUnlessHeld(tenantId, lease, isHeld, row?.lease.token);
        for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
      }
      return super.withdrawByTenantIdAndExecutionIdIfQueued(tenantId, executionId);
    }
  })(seam.clock, seam.application, seam.database);

/** The cases that refuse the store `build` makes, by name. */
async function refusedBy(
  build: (seam: InstanceSeam) => InMemoryChildExecutionQueueRepository,
): Promise<string[]> {
  const target = inMemoryTarget((seam) => ({ childQueue: build(seam), leases: leasesOf(seam) }));
  const failed: string[] = [];
  for (const { name, run } of CHILD_WITHDRAWAL_CASES)
    await withTarget(target, run)().catch(() => failed.push(name.replace("#1897: ", "")));
  return failed;
}

const RACE =
  "a withdrawal as the tree changes hands: a child its new holder found queued is never taken away by the former one";

describe("#1897: the contract refuses a store that withdraws wrongly", () => {
  it("one that ignores the lease: every case of a lost lease", async () => {
    const refused = await refusedBy(
      ({ clock, application, database }) => new TokenIgnored(clock, application, database),
    );

    expect(refused).toEqual([
      "a holder whose tree was taken over withdraws nothing: ExecutionError.Fenced, and the new holder's child waits on",
      "a lease that expired withdraws nothing, though nobody took it over",
      "a lease that was released withdraws nothing",
      "a tree with no lease row withdraws nothing",
      "a token above the row's withdraws nothing",
      "the lease of another execution or another tenant proves nothing",
      "a lost lease is said before what became of the child: a claimed or a missing one is refused too",
    ]);
  });

  it("one that reads the lease before its own write: the race alone", async () => {
    expect(await refusedBy(checkedApart)).toEqual([RACE]);
  });
});
