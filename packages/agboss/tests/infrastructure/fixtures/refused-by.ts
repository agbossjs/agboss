import type { ApplicationContext } from "../../../src/flow/context/application-context.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import type { Clock, StoreClock } from "../../../src/infrastructure/clock.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import type { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import type { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { ContractCase } from "../../../src/testing/contracts/define.js";
import {
  withTarget,
  type ContractTarget,
} from "../../../src/testing/contracts/instance-context.js";
import { ROOT_FAIRNESS_GROUPS } from "../../../src/testing/contracts/root-execution-queue-fairness.cases.js";
import { CHILD_FAIRNESS_GROUPS } from "../../../src/testing/contracts/child-execution-queue-fairness.cases.js";
import { TENANT_CAP_CASES } from "../../../src/testing/contracts/tenant-cap.contract.js";
import { inMemoryTarget } from "../contracts/store-kinds.js";

/** Runs every published case of the fair claim on a pair of queues (#1616) and names the ones that refuse it. */

type RootsClass = new (
  clock: Pick<StoreClock, "now">,
  application: ApplicationContext,
  database: InMemoryDatabase,
) => InMemoryRootExecutionQueueRepository;

type ChildrenClass = new (
  clock: Clock,
  application: ApplicationContext,
  database: InMemoryDatabase,
) => InMemoryChildExecutionQueueRepository;

/** The names of `cases` that `target` fails, without the prefix they share. */
async function failedOf<TStore>(
  target: ContractTarget<TStore>,
  cases: readonly ContractCase<TStore>[],
): Promise<string[]> {
  const failed: string[] = [];
  for (const { name, run } of cases) {
    const isPassed = await withTarget(target, run)().then(
      () => true,
      () => false,
    );
    if (!isPassed) failed.push(name.replace(/^(fair claim|tenant cap) \(#1616\): /, ""));
  }
  return failed;
}

/** The cases that `Roots` and `Children` fail: of each queue's own contract, and of the cap the two share. */
export const refusedBy = async (
  Roots: RootsClass,
  Children: ChildrenClass = InMemoryChildExecutionQueueRepository,
): Promise<{ queue: string[]; children: string[]; shared: string[] }> => ({
  queue: await failedOf(
    inMemoryTarget(
      ({ storeClock, application, database }) => new Roots(storeClock, application, database),
    ),
    ROOT_FAIRNESS_GROUPS.flatMap((group) => group.cases),
  ),
  children: await failedOf(
    inMemoryTarget(
      ({ clock, application, database }) => new Children(clock, application, database),
    ),
    CHILD_FAIRNESS_GROUPS.flatMap((group) => group.cases),
  ),
  shared: await failedOf(
    inMemoryTarget(({ clock, storeClock, application, database }) => ({
      rootQueue: new Roots(storeClock, application, database),
      childQueue: new Children(clock, application, database),
      leases: new InMemoryExecutionLeaseRepository(storeClock, application, database),
    })),
    TENANT_CAP_CASES,
  ),
});
