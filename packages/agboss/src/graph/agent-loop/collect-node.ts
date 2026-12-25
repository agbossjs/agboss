import { HumanMessage } from "../../langchain-adapter/messages.js";
import type { ApprovalRecord } from "../../pause/index.js";
import { invalidArgumentsMessage, rejectionMessage } from "../../prompts/agents.js";
import { fileMessagesOf } from "./collect-files.js";
import type { AsyncNode } from "../types.js";
import {
  callsOf,
  invalidCallsOf,
  keptReminderTokenOf,
  toolNamed,
  type AgentLoopDeps,
  type ToolCallRequest,
} from "./deps.js";
import { loopPoliciesOf } from "./model-pii.js";
import { normalizedArgsDigestOf } from "./repeat-guard.js";
import {
  loopUsage,
  type AgentLoopStateType,
  type AgentLoopUpdate,
  type UnsettledCallEntry,
} from "./state.js";
import { stopErrorOf, storedFailureOf } from "./tool-stops.js";
import type { RagCallRecord } from "../../flow/runtime/rag-calls.js";
import { totalCost } from "../../finops/usage.js";
import { meshLimitAt, type MeshLimitPlace } from "../../mesh/mesh-errors.js";
import { meshLimitErrorOf } from "../../mesh/mesh-wire.js";
import { lazyLoad } from "../../infrastructure/clock.js";

/** What the model reads for a call: its stored result, or who rejected it and why. */
function contentOf(state: AgentLoopStateType, call: ToolCallRequest): string {
  const stored = state.results[call.callId];
  if (stored !== undefined) return stored.content;
  const decision = state.decisions[call.callId];
  return rejectionMessage(decision?.by ?? "the loop", decision?.reason);
}

/**
 * The decided calls of this move, as the flow keeps them (#100: the turn ends after a decision).
 * The flow's state is checkpointed and its records are read by whoever audits: a record holds the
 * arguments as the approver saw them and the result as the model read it — masked by the PII
 * policies (#1295c) — never the real values; a result with no masked form kept is left out.
 */
function decidedCalls(
  state: AgentLoopStateType,
  calls: readonly ToolCallRequest[],
  deps: AgentLoopDeps,
): ApprovalRecord[] {
  const set = loopPoliciesOf(state, deps);
  return calls.flatMap((call) => {
    const decision = state.decisions[call.callId];
    if (decision === undefined) return [];
    const prepared = state.prepared[call.callId];
    const args = prepared?.kind === "ready" ? prepared.shown : {};
    const content = contentOf(state, call);
    const result =
      set === undefined || set.isEmpty
        ? content
        : state.piiMasked[set.maskCacheKeyOf(content, true)];
    return [
      {
        agent: deps.agent.name,
        tool: call.tool,
        args,
        approved: decision.approved,
        by: decision.by,
        ...(result === undefined ? {} : { result }),
      },
    ];
  });
}

/**
 * The first call of the move a tool interceptor stopped (#384), or whose tool met a mesh limit
 * (#398), fails the step, with the loop's spend: a stop as a `StepError`, a mesh limit as
 * itself — at the loop's path, the model never reads it. A call that failed the step (#899) fails it
 * with its own error.
 */
function stoppedErrorOf(
  state: AgentLoopStateType,
  calls: readonly ToolCallRequest[],
  agent: string,
): Error | undefined {
  for (const call of calls) {
    const stored = state.results[call.callId];
    const limit = meshLimitErrorOf(stored?.meshLimit);
    if (limit !== undefined) return meshLimitAt(limit, placeOf(state));
    if (stored?.failure !== undefined)
      return storedFailureOf(state.runId, call.callId, stored.failure);
    const stop = stored?.stop;
    if (stop === undefined) continue;
    const stopped = { agent, tool: call.tool, callId: call.callId, runId: state.runId };
    return stopErrorOf(stopped, stop, loopUsage(state));
  }
  return undefined;
}

/** Where the loop met a mesh limit: its path, its spend so far and the spend not in state yet. */
const placeOf = (state: AgentLoopStateType): MeshLimitPlace => ({
  path: state.flowPath,
  spentUsd: totalCost(state.usage),
  usage: loopUsage(state),
});

/**
 * Fan-in after the tool tasks: one tool message per call in the MOVE's order (not completion
 * order), the decisions recorded, the calls' records appended to the visit's trajectory in that
 * order (#395); then the model takes its next turn. A call a tool interceptor stopped fails the
 * step instead (#384).
 */
const fileUpdateOf = (files: Awaited<ReturnType<typeof fileMessagesOf>>) => ({
  ...(files.usage.length === 0 ? {} : { usage: [...files.usage] }),
  ...(files.messages.length === 0
    ? {}
    : {
        fileTally: files.tally,
        seen: [...files.seen],
        piiTokens: files.tokens,
        piiMasked: files.piiMasked,
      }),
});

export function makeCollectNode(
  deps: AgentLoopDeps,
): AsyncNode<AgentLoopStateType, AgentLoopUpdate> {
  return async (state) => {
    const calls = callsOf(state.move);
    const stopped = stoppedErrorOf(state, calls, deps.agent.name);
    if (stopped !== undefined) throw stopped;
    const unread = invalidCallsOf(state.move);
    const { moveToolMessagesOf, collectedSpinsOf } = await lazyLoad(
      import("./reminder-envelope.js"),
    );
    // a declared loop policy (#1525): the move's streaks, their reminders, or `LimitError.ToolSpin`
    const spins = await collectedSpinsOf(state, deps);
    const framed = spins === undefined ? state : { ...state, results: spins.results };
    // the run's reminder token: kept, else minted by the move that brings its first guide (#1527)
    const { messages, token } = moveToolMessagesOf(framed, calls, deps, (call) =>
      contentOf(state, call),
    );
    // calls whose arguments were no JSON have no place in the move the model is sent back (#395)
    if (unread.length > 0) messages.push(new HumanMessage(invalidArgumentsMessage(unread)));
    // the files of the results follow the tool messages, each call's in a user message (#899 §2)
    const files = await fileMessagesOf(state, calls, deps);
    messages.push(...files.messages);
    const trajectory = [...calls, ...unread].flatMap((call) => {
      const record = state.callRecords[call.callId];
      return record === undefined ? [] : [record];
    });
    const retrievals = calls.flatMap((call) =>
      (state.results[call.callId]?.searches ?? []).map((search): RagCallRecord => ({
        ...search,
        turnIndex: state.history.length,
      })),
    );
    const unsettledCalls = unsettledCallsOf(state, calls, deps);
    return {
      messages,
      move: null,
      ...(token === keptReminderTokenOf(state) ? {} : { reminderToken: token }),
      approvals: decidedCalls(state, calls, deps),
      trajectory,
      retrievals,
      ...(unsettledCalls.length === 0 ? {} : { unsettledCalls }),
      ...(spins === undefined ? {} : { spinLog: spins.entries }),
      ...fileUpdateOf(files),
    };
  };
}

/** Collects calls that ran with withheld answers or left an unknown outcome for the repeat guard (#1843). */
function unsettledCallsOf(
  state: AgentLoopStateType,
  calls: readonly ToolCallRequest[],
  deps: AgentLoopDeps,
): UnsettledCallEntry[] {
  return calls.flatMap((call): UnsettledCallEntry[] => {
    const stored = state.results[call.callId];
    const prepared = state.prepared[call.callId];
    if (stored === undefined || prepared === undefined) return [];
    if (prepared.kind === "replied" && prepared.repeatRefusal !== undefined) return [];
    const argsDigest = normalizedArgsDigestOf(
      prepared.args,
      toolNamed(deps.agent, prepared.tool)?.input,
    );
    if (stored.isAnswerWithheld === true)
      return [{ tool: prepared.tool, argsDigest, why: "withheld" }];
    if (stored.unknownCall !== undefined)
      return [
        {
          tool: prepared.tool,
          argsDigest,
          why: "unknown-outcome",
          ...(stored.unknownCall.callId === undefined ? {} : { callId: stored.unknownCall.callId }),
          ...(stored.unknownCall.callIds === undefined
            ? {}
            : { callIds: stored.unknownCall.callIds }),
        },
      ];
    return [];
  });
}
