import { ExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import {
  collect,
  nothingHeld,
} from "../../../src/testing/contracts/execution-lease-fence-gc.cases.js";
import type { TestApp } from "../../../src/testing/test-app.js";

/** Every tree that ended is collected, as the sweeps leave it long after its end: no lease, no fence row, its ids marked (#1689). */
export async function collectedTreesOf(app: TestApp): Promise<readonly string[]> {
  const leases = app.resolve(ExecutionLeaseRepository);
  const later = new Date("2999-01-01");
  await leases.deleteEndedTreeMetadataBefore(later, 10, () => Promise.resolve(true));
  const gone = await collect(leases, later, 10, nothingHeld);
  return gone.map(({ rootExecutionId }) => rootExecutionId);
}
