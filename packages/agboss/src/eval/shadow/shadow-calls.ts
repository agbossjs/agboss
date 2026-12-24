import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history-types.js";
import type { ChildExecutionRecord } from "../../flow/runtime/child-records.js";
import { ComponentKind, type ScopeValueRecord } from "../../flow/runtime/records.js";
import type { ExecutionStepRecord } from "../../flow/runtime/step-records.js";
import { ToolCallStatus, type ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import type { RagCallRecord } from "../../flow/runtime/rag-calls.js";
import { ActionCallStatus, type ActionCallRecord } from "../../flow/runtime/action-calls.js";
import { A2ACallStatus, type A2ACallRecord } from "../../flow/runtime/a2a-calls.js";
import { isComparable } from "../../rag/search-identity.js";
import { ShadowBoundary } from "./shadow-kinds.js";
import type { ShadowAnswer, ShadowCall } from "./shadow-cassette.js";

/**
 * The calls a kept execution's tree made that left the process (#1477), as the cassette answers them: its agents' tool
 * calls (an MCP server's tool — named `<server>__<tool>` — on the MCP boundary), its knowledge-base searches, and its own
 * actions' and its children's actions' calls with their arguments, and its calls to A2A agents (#1586). A call that
 * never ran (an interceptor's reply, a declined approval, invalid arguments) gave no answer and is not one. A record
 * 0.1.3 kept has no action calls: its root's actions are read from its scope, by name alone, and a child's keep no scope
 * — a replay that runs one misses (fail closed).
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

/** A search, by its query and what else it asked; one that does not say what it asked, or says it cannot be compared, answers none (its replay misses). */
const retrievalOf = ({ rag, query, results, search }: RagCallRecord): readonly ShadowCall[] =>
  search === undefined || !isComparable(search)
    ? []
    : [
        {
          boundary: ShadowBoundary.Rag,
          name: rag,
          input: query,
          options: search,
          hasInput: true,
          answer: { kind: "returns", value: { results } },
        },
      ];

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

/** An action's visit: its output, or the code of its failure; its arguments are what it read (#1586). */
function recordedActionOf(call: ActionCallRecord): ShadowCall {
  const answer: ShadowAnswer =
    call.status === ActionCallStatus.Succeeded
      ? { kind: "returns", value: call.output }
      : { kind: "fails", code: call.error?.code ?? call.status };
  return {
    boundary: ShadowBoundary.Action,
    name: call.step.component.name,
    input: call.input,
    hasInput: true,
    answer,
  };
}

/** A call to an A2A agent, by `<agent>.<operation>` (#1586). */
function a2aCallOf(call: A2ACallRecord): ShadowCall {
  const answer: ShadowAnswer =
    call.status === A2ACallStatus.Succeeded
      ? { kind: "returns", value: call.output }
      : { kind: "fails", code: call.error?.code ?? call.status };
  return {
    boundary: ShadowBoundary.A2A,
    name: `${call.agent}.${call.operation}`,
    input: call.input,
    ...(call.contextId === undefined ? {} : { options: { contextId: call.contextId } }),
    hasInput: true,
    answer,
  };
}

interface CallTree {
  readonly toolCalls: readonly ToolCallRecord[];
  readonly retrievals: readonly RagCallRecord[];
  readonly actionCalls?: readonly ActionCallRecord[] | undefined;
  readonly a2aCalls?: readonly A2ACallRecord[] | undefined;
  readonly children: readonly ChildExecutionRecord[];
}

function treeCallsOf(tree: CallTree): ShadowCall[] {
  return [
    ...tree.toolCalls.flatMap((call) => toolCallOf(call) ?? []),
    ...tree.retrievals.flatMap(retrievalOf),
    ...(tree.actionCalls ?? []).map(recordedActionOf),
    ...(tree.a2aCalls ?? []).map(a2aCallOf),
    ...tree.children.flatMap(treeCallsOf),
  ];
}

/**
 * Every call of the kept execution's tree the cassette answers. A record that kept no action calls (0.1.3) is read
 * the old way: its root's actions from its scope, by name alone.
 */
export const shadowCallsOf = (record: ExecutionHistoryRecord): readonly ShadowCall[] => [
  ...treeCallsOf(record),
  ...(record.actionCalls === undefined ? actionCallsOf(record) : []),
];
