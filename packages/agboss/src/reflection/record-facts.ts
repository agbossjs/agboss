import { CostReport } from "../finops/usage.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import type { EndedRunFacts, ReflectedStep } from "./run-facts.js";
import { closedPausesOf, launchNodesOf } from "./run-pauses.js";

/** What a feedback, or a repeat after a crash, needs of a run, read from the run's history record (#1664). */

const UNKNOWN = { buildId: "unknown", profile: "base" };

/** The visit that ended the run, when the record's steps do not hold it: it is named, with the run's own error; what it spent and how long it took nobody kept. */
function failedVisitOf({
  failedStep,
  error,
  endedAt,
  steps,
}: ExecutionHistoryRecord): readonly ReflectedStep[] {
  if (failedStep === undefined || error === undefined || endedAt === undefined) return [];
  const { nodeId, visitNumber } = failedStep;
  if (steps.some(({ step }) => step.nodeId === nodeId && step.visitNumber === visitNumber))
    return [];
  return [
    {
      step: failedStep,
      error,
      judgeVerdicts: [],
      guardrailDecisions: [],
      spend: CostReport.fromUsage([]),
      startedAt: endedAt,
      endedAt,
      isUntimed: true,
    },
  ];
}

/**
 * The facts of the run a history record keeps. A run that has not ended has no summary yet: it is one of `running`, the build and
 * profile of the instance that reads it, and its active time is not known.
 */
export function factsOfRecord(
  record: ExecutionHistoryRecord,
  running: Pick<EndedRunFacts, "buildId" | "profile">,
): EndedRunFacts {
  const startedAt = new Date(record.startedAt);
  const hasEnded = record.endedAt !== undefined;
  const endedAt = hasEnded ? new Date(record.endedAt) : startedAt;
  const identity = hasEnded ? UNKNOWN : running;
  const wallMs = hasEnded ? endedAt.getTime() - startedAt.getTime() : undefined;
  return {
    tenantId: record.tenantId,
    executionId: record.executionId,
    threadId: record.threadId,
    workflow: record.workflow.name,
    buildId: record.treeSummary?.buildId ?? identity.buildId,
    profile: record.treeSummary?.profile ?? identity.profile,
    isShadowDryRun: false,
    status: record.status,
    startedAt,
    endedAt,
    durationMs: record.treeSummary?.activeDurationMs ?? wallMs,
    steps: [...record.steps, ...failedVisitOf(record)],
    pauses: closedPausesOf(record.pauses, launchNodesOf(record.children)),
    path: record.path,
    spend: record.spend,
    error: record.error,
  };
}
