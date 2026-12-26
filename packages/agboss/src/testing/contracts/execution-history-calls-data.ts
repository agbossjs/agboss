import type { ErrorRecord } from "../../core/error-record.js";
import type { StepRecord } from "../../flow/context/execution-context.js";
import {
  A2ACallOperation,
  A2ACallStatus,
  type A2ACallRecord,
} from "../../flow/runtime/a2a-calls.js";
import { ActionCallStatus, type ActionCallRecord } from "../../flow/runtime/action-calls.js";
import {
  ChildExecutionStatus,
  type ChildExecutionRecord,
} from "../../flow/runtime/child-records.js";
import { bareRecordOf, ComponentKind, OutdatedReason } from "../../flow/runtime/records.js";
import { CostReport } from "../../finops/usage.js";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history.repository.js";
import { recordOf, SEARCHED } from "./execution-history-data.js";

/** The records the cases of #1586's fields (`execution-history-calls.cases.ts`) save: every status and operation, a nested child. */

export const stepOf = (
  name: string,
  kind: ComponentKind,
  visitNumber = 1,
  callId?: string,
): StepRecord => ({
  component: bareRecordOf(name, kind),
  nodeId: name,
  visitNumber,
  idempotencyKey: `e1:${name}:${String(visitNumber)}${callId === undefined ? "" : `:${callId}`}`,
  callId,
  itemIndex: undefined,
  copyNumber: 1,
  toolLoopIteration: undefined,
  validationAttempts: 0,
});

export const failureOf = (code: string, message: string): ErrorRecord => ({
  name: "ExecutionError",
  code,
  lineage: [code],
  message,
});

export const AT = { startedAt: "2026-01-05T09:00:01.000Z", endedAt: "2026-01-05T09:00:02.000Z" };

/** The visits of actions: one that gave a value, a `oneOf` variant, a void one, a failed and a timed-out one. */
export const actionCallsOf = (text: string): ActionCallRecord[] => [
  {
    step: stepOf("lookup-order", ComponentKind.Action),
    input: { orderId: "order-7", notes: [text, null] },
    output: { status: "shipped", eta: 3, nested: { text } },
    status: ActionCallStatus.Succeeded,
    ...AT,
  },
  {
    step: stepOf("classify-order", ComponentKind.Action, 2),
    input: { orderId: "order-7" },
    output: { reason: text },
    variant: "RefundDecision",
    status: ActionCallStatus.Succeeded,
    ...AT,
  },
  {
    step: stepOf("notify-desk", ComponentKind.Action),
    input: {},
    status: ActionCallStatus.Succeeded,
    ...AT,
  },
  {
    step: stepOf("charge-card", ComponentKind.Action),
    input: { amount: 12.5 },
    status: ActionCallStatus.Failed,
    error: failureOf("step.action", text),
    ...AT,
  },
  {
    step: stepOf("ship-parcel", ComponentKind.Action),
    input: { parcel: "p-1" },
    status: ActionCallStatus.TimedOut,
    error: failureOf("step.action-outcome-unknown", "ran past its timeout"),
    ...AT,
  },
];

/** The calls to an A2A agent: every operation, a failed one, and one made by an agent's tool. */
export const a2aCallsOf = (text: string): A2ACallRecord[] => {
  const step = stepOf("desk-action", ComponentKind.Action);
  const calls: [A2ACallOperation, unknown, unknown][] = [
    [A2ACallOperation.Execute, { question: text }, { answer: "in the depot" }],
    [A2ACallOperation.Send, { text }, { task: { id: "t-1", state: "completed" }, text, files: [] }],
    [A2ACallOperation.Reply, { taskId: "t-1", answer: text }, { text: "done", data: { n: 1 } }],
    [A2ACallOperation.GetTask, { taskId: "t-1" }, { id: "t-1", state: "completed" }],
    [A2ACallOperation.Cancel, { taskId: "t-1" }, { id: "t-1", state: "canceled" }],
    [A2ACallOperation.AgentCard, {}, { name: "depot", skills: [{ id: "locate" }] }],
  ];
  return [
    ...calls.map(([operation, input, output], index) => ({
      step,
      agent: "depot-agent",
      operation,
      ...(operation === A2ACallOperation.Execute ? { key: "first", contextId: "context-1" } : {}),
      ...(typeof input === "object" && input !== null && "taskId" in input
        ? { taskId: "t-1" }
        : {}),
      input,
      output,
      status: A2ACallStatus.Succeeded,
      startedAt: `2026-01-05T09:00:0${String(index)}.000Z`,
      endedAt: `2026-01-05T09:00:0${String(index + 1)}.000Z`,
    })),
    {
      step: stepOf("lookup-agent", ComponentKind.Agent, 1, "call-9"),
      agent: "depot-agent",
      operation: A2ACallOperation.Execute,
      input: { question: "where?" },
      status: A2ACallStatus.Failed,
      error: failureOf("a2a.task-failed", text),
      ...AT,
    },
  ];
};

export const transcriptsOf = (text: string): Record<string, string> => ({
  "9f2c:vision-model:512:abc123": text,
  "4e1d:vision-model:512:abc123": "a parcel label",
});

/** What a child that ended keeps in every case, whatever of #1586 it has. */
const childBase = {
  parentExecutionId: "e1",
  rootExecutionId: "e1",
  workflow: {
    name: "refund-workflow",
    version: "1.0.0",
    startedVersion: "1.0.0",
    configHash: "ab",
  },
  depth: 2,
  launchedBy: { nodeId: "refund-workflow", visitNumber: 1 },
  start: bareRecordOf("refund-workflow-start", ComponentKind.WorkflowStart),
  input: { orderId: "order-7" },
  status: ChildExecutionStatus.Finished as const,
  finish: bareRecordOf("refund-workflow-finish", ComponentKind.WorkflowFinish),
  output: { refunded: true },
  path: ["refund-workflow-start", "refund-action", "refund-workflow-finish"],
  spend: CostReport.fromUsage([]),
  toolCalls: [],
  retrievals: [SEARCHED],
  steps: [],
  pauses: [],
};

/** The scope of the child: a value, and one that was outdated. */
const childScopeOf = (text: string) => ({
  scope: [
    {
      valueId: "refund-action:1/RefundResult",
      slot: "RefundResult",
      producer: "refund-action",
      value: { refunded: true, note: text },
      builtFrom: ["refund-workflow-start:1/Order"],
    },
  ],
  outdatedValues: [
    {
      valueId: "refund-action:1/Draft",
      slot: "Draft",
      producer: "refund-action",
      value: { draft: 1 },
      builtFrom: [],
      outdated: { byValueId: "refund-action:1/RefundResult", reason: OutdatedReason.Replaced },
    },
  ],
});

/** A child that ended, with all that #1586 keeps of it, and a grandchild with some. */
export const childOf = (text: string): ChildExecutionRecord => ({
  ...childBase,
  executionId: "c1",
  ...childScopeOf(text),
  actionCalls: actionCallsOf(text),
  a2aCalls: a2aCallsOf(text),
  fileTranscripts: transcriptsOf(text),
  children: [
    {
      ...childBase,
      executionId: "c2",
      parentExecutionId: "c1",
      depth: 3,
      scope: [],
      outdatedValues: [],
      actionCalls: [],
      a2aCalls: [],
      children: [],
    },
  ],
});

export const withCallsOf = (id: string, text: string): ExecutionHistoryRecord =>
  recordOf(id, {
    actionCalls: actionCallsOf(text),
    a2aCalls: a2aCallsOf(text),
    fileTranscripts: transcriptsOf(text),
    children: [childOf(text)],
  });
