import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import type { EndedRunFacts } from "./run-facts.js";

/** What a feedback needs of the run it is about, read from the run's history record (#1664). */

const NO_BUILD = "unknown";
const NO_PROFILE = "base";

/** The facts of the run a history record keeps; `ownerId` is the thread's owner, read by the caller. */
export function factsOfRecord(
  record: ExecutionHistoryRecord,
  ownerId: string | undefined,
): EndedRunFacts {
  const startedAt = new Date(record.startedAt);
  const endedAt = record.endedAt === undefined ? startedAt : new Date(record.endedAt);
  return {
    tenantId: record.tenantId,
    executionId: record.executionId,
    threadId: record.threadId,
    ownerId,
    workflow: record.workflow.name,
    buildId: record.treeSummary?.buildId ?? NO_BUILD,
    profile: record.treeSummary?.profile ?? NO_PROFILE,
    isShadowDryRun: false,
    status: record.status,
    startedAt,
    endedAt,
    durationMs: record.treeSummary?.activeDurationMs ?? endedAt.getTime() - startedAt.getTime(),
    steps: record.steps,
    path: record.path,
    spend: record.spend,
    error: record.error,
  };
}
