import { isGraphInterrupt } from "../../langchain-adapter/graph.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import {
  CarriedOrder,
  carryRecords,
  type CarriedRecords,
} from "../../flow/runtime/carried-records.js";
import type { AsyncNode } from "../types.js";
import { callsOf, invalidCallsOf } from "./deps.js";
import type { RagCallRecord } from "../../flow/runtime/rag-calls.js";
import { loopUsage, type AgentLoopStateType, type AgentLoopUpdate } from "./state.js";
import { carrierOf } from "../../flow/runtime/carried-scope.js";
import { carrySpend } from "../../flow/runtime/carried-spend.js";

/**
 * What a failed agent visit carries (#395 S6): its tool calls so far — collected ones, then the
 * move under way's that ended — its judges' verdicts and its input guardrails' decisions, from the
 * loop's state around the node that threw. Put before what that node carried itself (a judge's
 * verdicts of this round, a guardrail's blocking decision): those happened last. And the spend that
 * state holds (#899), whatever error the node threw: it is in no other state.
 */

/** The loop's records as its state holds them. */
export function loopRecordsOf(state: AgentLoopStateType): Partial<CarriedRecords> {
  const move = [...callsOf(state.move), ...invalidCallsOf(state.move)];
  const ended = move.flatMap((call) => {
    const record = state.callRecords[call.callId];
    return record === undefined ? [] : [record];
  });
  const searched = move.flatMap((call) =>
    (state.results[call.callId]?.searches ?? []).map((search): RagCallRecord => ({
      ...search,
      turnIndex: state.history.length,
    })),
  );
  return {
    toolCalls: [...state.trajectory, ...ended],
    retrievals: [...state.retrievals, ...searched],
    a2aCalls: state.a2aCalls,
    judgeVerdicts: state.judgeVerdicts,
    guardrailDecisions: state.guardrailDecisions,
  };
}

/** A loop node whose failure carries the loop's records; a pause passes as it is. */
export const carryingLoopRecords =
  (
    node: AsyncNode<AgentLoopStateType, AgentLoopUpdate>,
  ): AsyncNode<AgentLoopStateType, AgentLoopUpdate> =>
  async (state: AgentLoopStateType, config?: RunnableConfig): Promise<AgentLoopUpdate> => {
    try {
      return await node(state, config);
    } catch (thrown) {
      const error: unknown = carrierOf(thrown);
      if (!isGraphInterrupt(error)) {
        carryRecords(error, loopRecordsOf(state), CarriedOrder.Before);
        carrySpend(error, loopUsage(state));
      }
      throw error;
    }
  };
