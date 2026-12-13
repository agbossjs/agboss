import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history-types.js";
import type { ChildExecutionRecord } from "../../flow/runtime/child-records.js";
import { ComponentKind, type ScopeValueRecord } from "../../flow/runtime/records.js";
import type { ExecutionStepRecord } from "../../flow/runtime/step-records.js";
import { ToolCallStatus, type ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import type { RagCallRecord } from "../../flow/runtime/rag-calls.js";
import { ShadowBoundary } from "./shadow-kinds.js";
import type { ShadowAnswer, ShadowCall } from "./shadow-cassette.js";

/**
 * The calls a kept execution's tree made that left the process (#1477), as the cassette answers them: its agents' tool
 * calls (an MCP server's tool — named `<server>__<tool>` — on the MCP boundary), its knowledge-base searches, and its own
 * actions' results read from its scope. A call that never ran (an interceptor's reply, a declined approval, invalid
 * arguments) gave no answer and is not one. A child's actions keep no scope: a replay that runs one misses (fail closed).
 */

/** Where an MCP facade's name splits: `<server>__<tool>` (a `@Tool`'s name is kebab-case, never with `__`). */
export const MCP_SEPARATOR = "__";

const RAN = new Set<ToolCallStatus>([
  ToolCallStatus.Succeeded,
  ToolCallStatus.Failed,
  ToolCallStatus.TimedOut,
  ToolCallStatus.Refused,
]);

/** A tool call's end: its output, its refusal (the reason the model read, masked as kept), or its failure's code. */
function answerOf(call: ToolCallRecord): ShadowAnswer {
  if (call.status === ToolCallStatus.Succeeded) return { kind: "returns", value: call.output };
  if (call.status === ToolCallStatus.Refused)
    return { kind: "refuses", reason: call.error?.message ?? "" };
  return { kind: "fails", code: call.error?.code ?? call.status };
}

function toolCallOf(call: ToolCallRecord): ShadowCall | undefined {
  if (!RAN.has(call.status)) return undefined;
  const { name } = call.step.component;
  const answer = answerOf(call);
  const boundary = name.includes(MCP_SEPARATOR) ? ShadowBoundary.Mcp : ShadowBoundary.Tool;
  return { boundary, name, input: call.input, hasInput: true, answer };
}

const retrievalOf = (call: RagCallRecord): ShadowCall => ({
  boundary: ShadowBoundary.Rag,
  name: call.rag,
  input: call.query,
  hasInput: true,
  answer: { kind: "returns", value: { results: call.results } },
});

/** What one action's visit gave: the value of the one slot it wrote, nothing for one without output. */
function actionAnswerOf(
  step: ExecutionStepRecord,
  values: readonly ScopeValueRecord[],
): ShadowAnswer {
  if (step.error !== undefined) return { kind: "fails", code: step.error.code };
  const prefix = `${step.step.nodeId}:${String(step.step.visitNumber)}/`;
  const written = values.find((value) => value.valueId.startsWith(prefix));
  return { kind: "returns", value: written?.value };
}

/** The root's own actions, in the order their visits ended, each with what it gave. */
function actionCallsOf(record: ExecutionHistoryRecord): ShadowCall[] {
  const values = [...record.scope, ...record.outdatedValues];
  return record.steps
    .filter((step) => step.step.component.kind === ComponentKind.Action)
    .map((step) => ({
      boundary: ShadowBoundary.Action,
      name: step.step.component.name,
      hasInput: false,
      answer: actionAnswerOf(step, values),
    }));
}

interface CallTree {
  readonly toolCalls: readonly ToolCallRecord[];
  readonly retrievals: readonly RagCallRecord[];
  readonly children: readonly ChildExecutionRecord[];
}

function treeCallsOf(tree: CallTree): ShadowCall[] {
  return [
    ...tree.toolCalls.flatMap((call) => toolCallOf(call) ?? []),
    ...tree.retrievals.map(retrievalOf),
    ...tree.children.flatMap(treeCallsOf),
  ];
}

/** Every call of the kept execution's tree the cassette answers. */
export const shadowCallsOf = (record: ExecutionHistoryRecord): readonly ShadowCall[] => [
  ...treeCallsOf(record),
  ...actionCallsOf(record),
];
