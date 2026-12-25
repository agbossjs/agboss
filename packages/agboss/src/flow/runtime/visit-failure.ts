import { isGraphInterrupt } from "../../langchain-adapter/graph.js";
import { joinedSpend } from "../../finops/pass-spend.js";
import { quotedErrorRecordOf } from "../../pii/known-records.js";
import { handedOverOf, recordedHandOver } from "../../app/handed-over.js";
import { HandOverSite } from "../../infrastructure/execution-audit-log.repository.js";
import { errorHandlerOf, type RuntimeNode } from "./graph-model.js";
import type { Reported } from "./node-runner.js";
import { markCarriedRecorded, onlySpendUp, unrecordedSpendOf } from "./carried-spend.js";
import type { ExecutionStateUpdate } from "./state.js";
import { CarriedOrder, carryRecords } from "./carried-records.js";
import { executionScopeOf, stepScopeOf } from "./carried-scope.js";
import { failedVisitOf, failureCarryingStep, type VisitSite } from "./visit-step.js";
import { handledErrorOf, type ComponentRecords } from "./workflow-keys.js";
import { sidePathEntered } from "./limits.js";

/** What every visit adds to the execution's counters: the path, its visits and its steps. */
export function visited(node: RuntimeNode, isStep: boolean): ExecutionStateUpdate {
  return { path: [node.id], visits: { [node.id]: 1 }, steps: isStep ? 1 : 0 };
}

/**
 * What rises from a step that runs again: the hold it met (#1458, #1763), or the hand-over `raised` behind its `error`
 * (#471); what the step spent goes to the ledger now.
 */
export function risenFromStep<T>(frame: VisitSite["frame"], error: unknown, raised: T): T {
  onlySpendUp(error, stepScopeOf(frame), raised, executionScopeOf(frame.execution.executionId));
  return raised;
}

/** A failure the node's `.onError` takes: kept as a record, the side path next; else rethrown. */
export function caught(
  deps: ComponentRecords,
  visit: VisitSite,
  error: unknown,
  { ranAsStep, reported }: { readonly ranAsStep: boolean; readonly reported: Reported },
  signal: AbortSignal | undefined,
): ExecutionStateUpdate {
  const { node } = visit;
  if (isGraphInterrupt(error)) throw error;
  // what the failed step's code recorded travels with its failure, as a tool call's does (#1586)
  const scope = stepScopeOf(visit.frame);
  const { actionCalls, a2aCalls } = reported;
  carryRecords(error, { actionCalls, a2aCalls }, CarriedOrder.After, scope);
  // a lost lease, a fenced write or an interruption is no failure of the step: another instance
  // goes on (#265, #471) — a fenced error behind the failure first, rethrown as it is
  const handedOver = handedOverOf(error, signal);
  if (handedOver !== undefined)
    throw recordedHandOver(
      risenFromStep(visit.frame, error, handedOver),
      HandOverSite.Step,
      visit.frame,
    );
  const record = quotedErrorRecordOf(error);
  const handler = errorHandlerOf(node.exits, record);
  const usage = joinedSpend(unrecordedSpendOf(error, scope), reported.usage);
  if (handler === undefined) throw failureCarryingStep(visit, error, usage);
  const handled = handledErrorOf(deps, record, node.id, handler.to);
  const failed = failedVisitOf(visit, error, usage);
  markCarriedRecorded(error, scope);
  return {
    ...visited(node, ranAsStep),
    lastError: record,
    next: handler.to,
    usage,
    ...failed,
    children: [...reported.children],
    piiTokens: reported.piiTokens,
    handledErrors: [handled],
    ...sidePathEntered(visit.state, record, handler.to, node, handled),
  };
}
