import type { ErasureScope, StoreErasure } from "./execution-erasure.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { inScopeOf } from "./in-memory-erase.js";

/** The row that says a run was counted: ids only, gone after `expiresAt`. */
export interface ReflectionCountedRun {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly expiresAt: Date;
}

/** The reflection rollups (#1664, by tenant), the runs they counted (by tenant and root) and their anomaly samples (by tenant, owner, thread and root). */
export function erasedReflection(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  const isIn = inScopeOf(database, scope);
  let rollups = 0;
  for (const [key, { tenantId }] of [...database.reflectionBuckets])
    if (isIn({ tenantId })) rollups += Number(database.reflectionBuckets.delete(key));
  let counted = 0;
  for (const [key, { tenantId, rootExecutionId }] of [...database.reflectionCountedRuns])
    if (isIn({ tenantId, rootExecutionId }))
      counted += Number(database.reflectionCountedRuns.delete(key));
  let anomalies = 0;
  for (const [key, row] of [...database.reflectionAnomalies]) {
    const { tenantId, ownerId, threadId, executionId: rootExecutionId } = row;
    if (isIn({ tenantId, ownerId, threadId, rootExecutionId }))
      anomalies += Number(database.reflectionAnomalies.delete(key));
  }
  return {
    erased: {
      agboss_reflection_rollups: rollups,
      agboss_reflection_counted_runs: counted,
      agboss_reflection_anomalies: anomalies,
    },
    tombstoned: {},
    cleared: {},
    notSelected: [],
  };
}
