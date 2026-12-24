import { RagCallMode, type RagCallRecord } from "../../flow/runtime/rag-calls.js";
import { RagScope } from "../../rag/types.js";
import { CostReport } from "../../finops/usage.js";
import { bareRecordOf, ComponentKind } from "../../flow/runtime/records.js";
import {
  ExecutionHistoryStatus,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
  type ExecutionHistoryRepository,
} from "../../infrastructure/execution-history.repository.js";

/** The records and helpers the execution history contract's cases share. */

/** A search with all it asked (#1477): a replay compares every field a store gives back. */
export const SEARCHED: RagCallRecord = {
  rag: "policy-rag",
  query: "refunds",
  results: [{ text: "within 30 days", source: "policy.md", score: 0.5 }],
  mode: RagCallMode.Context,
  agent: "refund-agent",
  turnIndex: 0,
  search: {
    topK: 1,
    scope: RagScope.Custom,
    scopeId: "ksdjfhal",
    filter: "not-comparable",
  },
};

/** A record of the desk's execution — ended at 09:00:05 unless it rests paused. */
export const recordOf = (
  executionId: string,
  fields: Partial<ExecutionHistoryRecord> = {},
): ExecutionHistoryRecord => ({
  path: ["desk-workflow-start", "desk-agent", "desk-workflow-finish"],
  scope: [],
  outdatedValues: [],
  spend: CostReport.fromUsage([]),
  children: [],
  pauses: [],
  compensations: [],
  toolCalls: [],
  retrievals: [],
  steps: [],
  feedback: [],
  anomalies: [],
  executionId,
  rootExecutionId: executionId,
  threadId: "thread-1",
  tenantId: "acme",
  application: { name: "desk-application", version: "1.0.0", instanceId: "instance-1" },
  workflow: {
    name: "desk-workflow",
    version: "1.0.0",
    startedVersion: "1.0.0",
    configHash: "c0ffee",
  },
  status: ExecutionHistoryStatus.Finished,
  startedAt: "2026-01-05T09:00:00.000Z",
  ...(fields.status === ExecutionHistoryStatus.Paused ||
  fields.status === ExecutionHistoryStatus.Running
    ? {}
    : { endedAt: "2026-01-05T09:00:05.000Z" }),
  start: bareRecordOf("desk-workflow-start", ComponentKind.WorkflowStart),
  input: { text: "where is order 7?" },
  contexts: { tenant: { tenantId: "acme" }, execution: {} },
  ...fields,
});

export const DAY = {
  from: new Date("2026-01-05T00:00:00.000Z"),
  to: new Date("2026-01-06T00:00:00.000Z"),
};
export const ALL = { limit: 100 };

/** One piece of feedback: its score tells the entries apart. */
export const feedbackOf = (
  score: number,
  fields: Partial<ExecutionFeedbackEntry> = {},
): ExecutionFeedbackEntry => ({
  recordedAt: "2026-01-05T10:00:00.000Z",
  score,
  kind: "thumbs",
  tags: [],
  ...fields,
});

/** Every record of a search, page by page. */
export async function allOf(
  store: ExecutionHistoryRepository,
  search: Partial<Parameters<ExecutionHistoryRepository["query"]>[0]> = {},
  limit = 100,
): Promise<ExecutionHistoryRecord[]> {
  const found: ExecutionHistoryRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.query({ ...DAY, ...search, limit, cursor });
    found.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return found;
}

export const idsOf = (records: readonly ExecutionHistoryRecord[]): string[] =>
  records.map((record) => record.executionId);
