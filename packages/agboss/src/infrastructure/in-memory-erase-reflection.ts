import type { ErasureScope, StoreErasure } from "./execution-erasure.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { inScopeOf } from "./in-memory-erase.js";

/** The row that says a run was counted: ids only, gone after `expiresAt`. */
export interface ReflectionCountedRun {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly expiresAt: Date;
}

/** Removes the rows that `isIn` finds; how many. */
function removed<TRow>(rows: Map<string, TRow>, isIn: (row: TRow) => boolean): number {
  let count = 0;
  for (const [key, row] of [...rows]) if (isIn(row)) count += Number(rows.delete(key));
  return count;
}

/** The reflection rollups (#1664, by tenant), the runs they counted (by tenant and root), their anomaly samples and the scores (by tenant, owner, thread and root) and the keys of `scoreSample` (by tenant). */
export function erasedReflection(database: InMemoryDatabase, scope: ErasureScope): StoreErasure {
  const isIn = inScopeOf(database, scope);
  const isOfTenant = ({ tenantId }: { readonly tenantId: string }): boolean => isIn({ tenantId });
  const rollups = removed(database.reflectionBuckets, isOfTenant);
  const counted = removed(database.reflectionCountedRuns, ({ tenantId, rootExecutionId }) =>
    isIn({ tenantId, rootExecutionId }),
  );
  const anomalies = removed(
    database.reflectionAnomalies,
    ({ tenantId, ownerId, threadId, executionId }) =>
      isIn({ tenantId, ownerId, threadId, rootExecutionId: executionId }),
  );
  const scores = removed(
    database.reflectionScores,
    ({ tenantId, ownerId, threadId, rootExecutionId }) =>
      isIn({ tenantId, ownerId, threadId, rootExecutionId }),
  );
  const requests = removed(database.reflectionScoreRequests, isOfTenant);
  return {
    erased: {
      agboss_reflection_rollups: rollups,
      agboss_reflection_counted_runs: counted,
      agboss_reflection_anomalies: anomalies,
      agboss_reflection_scores: scores,
      agboss_reflection_score_requests: requests,
    },
    tombstoned: {},
    cleared: {},
    notSelected: [],
  };
}
