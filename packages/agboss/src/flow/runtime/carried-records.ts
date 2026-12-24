import type {
  ExecutionStepRecord,
  GuardrailDecisionRecord,
  JudgeVerdictRecord,
} from "./step-records.js";
import type { ToolCallRecord } from "./tool-calls.js";
import type { RagCallRecord } from "./rag-calls.js";
import type { ActionCallRecord } from "./action-calls.js";
import type { A2ACallRecord } from "./a2a-calls.js";
import { CarriedByScope, currentScope, isObject, type CarryScope } from "./carried-scope.js";

/**
 * What a failed visit carries to where its failure is recorded (#395 S6), the way a failure carries
 * the spend its state does not hold: the visit's tool calls, its retrievals, its judges' verdicts and its
 * guardrails' decisions — attached where it failed (the agent's loop, a guardrail), read by the
 * visit that records the failure (a side path, a failed branch) — and, when no side path takes it,
 * the visit's own step record, read by the child execution it ends.
 *
 * Kept beside the error object, never on it: a failure is a public class, its records are not its
 * fields; in this process only, like the error itself. And by the step, then the execution, they are of
 * (`carried-scope.ts`): an error object two executions throw carries nothing from one to the other.
 */
export interface CarriedRecords {
  readonly toolCalls: readonly ToolCallRecord[];
  readonly retrievals: readonly RagCallRecord[];
  /** The visit's action call and the calls its code made to A2A agents (#1586). */
  readonly actionCalls: readonly ActionCallRecord[];
  readonly a2aCalls: readonly A2ACallRecord[];
  readonly judgeVerdicts: readonly JudgeVerdictRecord[];
  readonly guardrailDecisions: readonly GuardrailDecisionRecord[];
  /** The failed visit's step record, once no side path took the failure. */
  readonly steps: readonly ExecutionStepRecord[];
}

const NOTHING: CarriedRecords = {
  toolCalls: [],
  retrievals: [],
  actionCalls: [],
  a2aCalls: [],
  judgeVerdicts: [],
  guardrailDecisions: [],
  steps: [],
};

const carried = new CarriedByScope<CarriedRecords>();

/** What a failure carries in a scope, the running step's unless told; nothing for one that carries nothing. */
export const carriedRecordsOf = (
  error: unknown,
  scope: CarryScope = currentScope(),
): CarriedRecords => carried.get(error, scope) ?? NOTHING;

/** What a failure carries, taken off it: the child execution it ends keeps them, no parent again. */
export const takeCarriedRecords = (
  error: unknown,
  scope: CarryScope = currentScope(),
): CarriedRecords => carried.take(error, scope) ?? NOTHING;

/** Several failures' records as one's, in their order. */
export const mergedRecordsOf = (all: readonly CarriedRecords[]): CarriedRecords => ({
  toolCalls: all.flatMap(({ toolCalls }) => toolCalls),
  retrievals: all.flatMap(({ retrievals }) => retrievals),
  actionCalls: all.flatMap(({ actionCalls }) => actionCalls),
  a2aCalls: all.flatMap(({ a2aCalls }) => a2aCalls),
  judgeVerdicts: all.flatMap(({ judgeVerdicts }) => judgeVerdicts),
  guardrailDecisions: all.flatMap(({ guardrailDecisions }) => guardrailDecisions),
  steps: all.flatMap(({ steps }) => steps),
});

/** Where records join what a failure carries: after it (later records), or before it (earlier ones). */
export enum CarriedOrder {
  After = "after",
  Before = "before",
}

/**
 * Adds records to what a failure carries, each list after (or, for what happened earlier — the
 * loop's state around the node that threw — before) the known one; a value that is no object
 * carries none.
 */
export function carryRecords(
  error: unknown,
  records: Partial<CarriedRecords>,
  order: CarriedOrder = CarriedOrder.After,
  scope: CarryScope = currentScope(),
): void {
  if (!isObject(error)) return;
  const known = carriedRecordsOf(error, scope);
  const joined = <TItem>(had: readonly TItem[], added: readonly TItem[] | undefined): TItem[] =>
    order === CarriedOrder.After ? [...had, ...(added ?? [])] : [...(added ?? []), ...had];
  carried.set(error, scope, {
    toolCalls: joined(known.toolCalls, records.toolCalls),
    retrievals: joined(known.retrievals, records.retrievals),
    actionCalls: joined(known.actionCalls, records.actionCalls),
    a2aCalls: joined(known.a2aCalls, records.a2aCalls),
    judgeVerdicts: joined(known.judgeVerdicts, records.judgeVerdicts),
    guardrailDecisions: joined(known.guardrailDecisions, records.guardrailDecisions),
    steps: joined(known.steps, records.steps),
  });
}
