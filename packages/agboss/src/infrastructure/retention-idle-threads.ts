import { treeKeyOf } from "./in-memory-database.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { Expiry } from "./expiry.js";
import type { ExecutionAuditLogRepository } from "./execution-audit-log.repository.js";
import type { ExecutionRecordRepository } from "./execution-record.repository.js";
import { finishedTreeOf } from "./ended-tree.js";
import type { RetentionSources } from "./retention-sweep.js";
import type { Milliseconds } from "../units/index.js";

/** The retention of rows that carry their own expiry: none after it (the cutoff is the clock's now). */
const DUE_NOW = 0;

/** How many idle threads of one workflow the store removes in one ask (`THREADS_PER_LOOK` of the Turn store, #1661). */
const IDLE_THREADS_PER_LOOK = 100;

const cutoffOf = (now: Date, ttl: Milliseconds): Date => new Date(now.getTime() - ttl);

/**
 * The idle threads of the workflows' memories: each older than its `ttl` by the `Clock`; the count removed (#1303).
 * The thread's trees go with it, and so do their audit rows: a tree whose record the sweep removed
 * would read as live to the audit sweep (no record counts as live) and keep its rows for good.
 * A tree that ended with an open pause keeps its thread until the recovery sweep closed it (#1876): its record tells how.
 */
export const idleThreadsExpiry = ({
  threadRecords,
  threadTtls,
  auditLog,
  pauses,
}: RetentionSources): Expiry => ({
  what: "the idle memory threads",
  batch: IDLE_THREADS_PER_LOOK,
  remove:
    threadRecords === undefined || threadTtls === undefined || threadTtls.size === 0
      ? undefined
      : async (now) => {
          const ended = finishedTreeOf(threadRecords, pauses);
          const asked = new Map<string, ExecutionTree>();
          const removed = await threadRecords.deleteIdleThreads(
            new Map([...threadTtls].map(([workflow, ttl]) => [workflow, cutoffOf(now, ttl)])),
            async (tree) => {
              const isEnded = await ended(tree);
              if (isEnded) asked.set(treeKeyOf(tree.tenantId, tree.rootExecutionId), tree);
              return isEnded;
            },
          );
          if (removed > 0 && auditLog !== undefined)
            await removeAuditOfGone(auditLog, threadRecords, asked, now);
          return removed;
        },
  retention: DUE_NOW,
});

/** The audit rows of the ended trees whose record is now gone: their thread was removed, nothing else reads them. */
async function removeAuditOfGone(
  auditLog: ExecutionAuditLogRepository,
  records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">,
  asked: ReadonlyMap<string, ExecutionTree>,
  now: Date,
): Promise<void> {
  const gone = new Set<string>();
  for (const [key, { tenantId, rootExecutionId }] of asked)
    if ((await records.findByTenantIdAndRunId(tenantId, rootExecutionId)) === undefined)
      gone.add(key);
  if (gone.size === 0) return;
  // every row of those trees, whenever it was written (up to this look's `now`)
  await auditLog.deleteExpired(new Date(now.getTime() + 1), ({ tenantId, rootExecutionId }) =>
    Promise.resolve(gone.has(treeKeyOf(tenantId, rootExecutionId))),
  );
}
