import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history.repository.js";

/**
 * What `GET /control/v1/executions?compact=true` and `agboss executions list` show of an execution (#1624, #1626): the header and the figures, never a
 * step, a message or a payload — so a coding agent that lists a hundred executions keeps its context window.
 */
export interface CompactExecutionSummary {
  readonly executionId: string;
  readonly threadId: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly workflowVersion: string;
  readonly start: string;
  readonly finish?: string;
  readonly status: ExecutionHistoryRecord["status"];
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly totalUsd?: number;
  readonly totalTokens?: number;
  readonly activeDurationMs?: number;
  readonly feedbackCount: number;
  readonly anomalyCodes: readonly string[];
  readonly payloadCompacted?: true;
}

/** The compact header of a kept execution. */
export function compactExecutionOf(record: ExecutionHistoryRecord): CompactExecutionSummary {
  const summary = record.treeSummary;
  return {
    executionId: record.executionId,
    threadId: record.threadId,
    tenantId: record.tenantId,
    workflow: record.workflow.name,
    workflowVersion: record.workflow.version,
    start: record.start.name,
    ...(record.finish === undefined ? {} : { finish: record.finish.name }),
    status: record.status,
    startedAt: record.startedAt,
    ...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }),
    ...(summary === undefined
      ? {}
      : {
          totalUsd: summary.totalUsd,
          totalTokens: summary.totalTokens,
          activeDurationMs: summary.activeDurationMs,
        }),
    feedbackCount: record.feedback.length,
    anomalyCodes: record.anomalies.map((mark) => mark.code),
    ...(record.payloadCompacted === true ? { payloadCompacted: true as const } : {}),
  };
}
