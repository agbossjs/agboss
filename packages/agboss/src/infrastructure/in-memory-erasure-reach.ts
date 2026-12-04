import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import {
  ErasureStatus,
  withoutSeal,
  type ErasureCancelOutcome,
  type ScopedTree,
} from "./execution-erasure.js";

/** The reads and the call-off of the in-memory erasure state (#1471), each one synchronous step, so each is atomic. */

/**
 * Calls a request off while it is in phase 1 (`Blocked`): its status becomes `Cancelled` — which releases its
 * block, a block being an unfinished job — and its runner's epoch is raised, so a runner that is draining finds
 * its next save refused. Phase 2 and a completed request are refused; a cancelled one is `cancelled` again.
 */
export function cancelledInMemoryErasure(
  database: InMemoryDatabase,
  jobId: string,
): ErasureCancelOutcome {
  const row = database.erasureJobs.get(jobId);
  if (row === undefined) return { kind: "unknown" };
  if (row.job.status === ErasureStatus.Cancelled) return { kind: "cancelled", job: row.job };
  if (row.job.status !== ErasureStatus.Blocked) return { kind: "refused", status: row.job.status };
  const job = {
    ...withoutSeal(row.job),
    status: ErasureStatus.Cancelled,
    epoch: row.job.epoch + 1,
  };
  database.erasureJobs.set(jobId, { job, leaseUntil: 0 });
  return { kind: "cancelled", job };
}

/** The tenant's roots no fence row names (a claim that carried no key): found by `execution_ids`, with no keys. */
export function unkeyedTrees(
  database: InMemoryDatabase,
  tenantId: string,
  after: string | undefined,
): ScopedTree[] {
  return [...database.rootTenants].flatMap(([root, tenant]) =>
    tenant === tenantId &&
    root > (after ?? "") &&
    !database.treeFences.has(treeKeyOf(tenantId, root))
      ? [{ tenantId, rootExecutionId: root, isCancelRequested: false, isErased: false }]
      : [],
  );
}
