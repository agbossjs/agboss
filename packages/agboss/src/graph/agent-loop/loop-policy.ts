import { LimitError, ToolSpinReason } from "../../core/error-families/limit-errors.js";
import { totalCost, type UsageRecord } from "../../finops/usage.js";
import {
  spinErrorsReminder,
  spinIdenticalReminder,
  spinSkippedMessage,
} from "../../prompts/agents.js";
import { usd } from "../../units/index.js";
import { callsOf, type AgentLoopDeps, type ToolCallRequest } from "./deps.js";
import type { ResolvedLoopPolicy } from "./limits.js";
import { argsDigestOf } from "./move-entries.js";
import {
  loopUsage,
  type AgentLoopStateType,
  type PreparedCall,
  type SpinEntry,
  type SpinOutcome,
  type StoredToolCall,
} from "./state.js";
import { ToolDataStatus, type SpinReply } from "./tool-data.js";

/**
 * An agent's declared spin protection at run time (#1525), loaded only by a loop whose agent declares
 * a `loopPolicy`: any other loop never reads this module and runs as before.
 *
 * `identicalCalls` is decided in the prepare node, after the `before` hooks settled each call's final
 * arguments and before any approval is asked: the call's `(tool, digest of its arguments)` is counted
 * among the last `windowSize` calls of the visit — the earlier moves' (the loop's `spinLog`) and the
 * calls before it in its own move — so `A(x) → A(x)`, `A(x) → B(y) → A(x)` and a move `[A(x), A(x)]`
 * are all caught, deterministically. At `failAt` the run fails with `LimitError.ToolSpin` before any
 * approver is paged; at `remindAt` the call is not run: it is answered with a trusted reminder.
 *
 * `consecutiveErrors` is decided in the collect node, which reads the move's results in call order: a
 * tool refused, failed or given invalid arguments call after call (a call the loop did not run for a
 * spin counts as refused; an ok call of the tool starts again from 0) gets a trusted reminder from
 * `remindAt` on, beside its own guide, and fails the run at `failAt`.
 */

/** A call as `identicalCalls` compares it: its tool and the digest of its final arguments. */
type SpinKey = Pick<SpinEntry, "tool" | "argsDigest">;

/** The key of a prepared call: the arguments it was prepared on — a hook's rewrite included. */
const keyOf = (prepared: PreparedCall): SpinKey => ({
  tool: prepared.tool,
  argsDigest: argsDigestOf(prepared.args),
});

/** Whether a prepared call is one the loop answered for a spin: only a replied call carries `spin`. */
const isSpinReply = (prepared: PreparedCall): boolean => (prepared as SpinReply).spin === true;

/** Which attempt of the same call this one is: 1 + the matches among the window's latest calls. */
export function identicalAttemptOf(
  policy: ResolvedLoopPolicy,
  earlier: readonly SpinKey[],
  key: SpinKey,
): number {
  const window = earlier.slice(Math.max(0, earlier.length - policy.windowSize));
  return (
    1 + window.filter((one) => one.tool === key.tool && one.argsDigest === key.argsDigest).length
  );
}

/**
 * The visit's calls before `call`, as `identicalCalls` counts them: the earlier moves' and the calls of
 * its move before it that were prepared — in this preparing (`ended`) or an earlier one.
 */
export function earlierKeysOf(
  state: AgentLoopStateType,
  ended: Readonly<Record<string, PreparedCall>>,
  call: ToolCallRequest,
): SpinKey[] {
  const move = callsOf(state.move);
  const before = move.slice(
    0,
    move.findIndex((one) => one.callId === call.callId),
  );
  const own = before.flatMap((one) => {
    const prepared = ended[one.callId] ?? state.prepared[one.callId];
    return prepared === undefined ? [] : [keyOf(prepared)];
  });
  return [...state.spinLog, ...own];
}

/** What a spin failure carries: its agent and the loop's spend, the spend not in state yet included. */
export interface SpinSite {
  readonly state: AgentLoopStateType;
  readonly agent: string;
  readonly spent: readonly UsageRecord[];
}

/** `LimitError.ToolSpin` with the loop's path and every record of its spend (#1525). */
export function toolSpinError(
  site: SpinSite,
  spin: { readonly tool: string; readonly reason: ToolSpinReason; readonly count: number },
  failAt: number,
): LimitError.ToolSpin {
  const { state, spent } = site;
  return new LimitError.ToolSpin({
    agent: site.agent,
    ...spin,
    failAt,
    path: state.flowPath,
    spentUsd: usd(totalCost(state.usage) + totalCost(spent)),
    usage: [...loopUsage(state), ...spent],
  });
}

/**
 * A ready call checked against `identicalCalls`: at `failAt` → `LimitError.ToolSpin`; at `remindAt` →
 * answered by the loop with a trusted reminder, never asked about and never run; else as it was.
 */
export function spinChecked(
  policy: ResolvedLoopPolicy,
  earlier: readonly SpinKey[],
  prepared: PreparedCall,
  site: SpinSite,
): PreparedCall {
  const threshold = policy.identicalCalls;
  if (threshold === undefined || prepared.kind !== "ready") return prepared;
  if (policy.ignoreTools.includes(prepared.tool)) return prepared;
  const count = identicalAttemptOf(policy, earlier, keyOf(prepared));
  const { tool } = prepared;
  if (count >= threshold.failAt)
    throw toolSpinError(
      site,
      { tool, reason: ToolSpinReason.IdenticalCall, count },
      threshold.failAt,
    );
  if (threshold.remindAt === undefined || count < threshold.remindAt) return prepared;
  const { args, from, argsDigest, remote } = prepared;
  return {
    tool,
    argsDigest,
    args,
    from,
    ...(remote === undefined ? {} : { remote }),
    kind: "replied",
    message: spinSkippedMessage(tool, count),
    spin: true,
    guides: [spinIdenticalReminder(tool, count, threshold.failAt)],
  };
}

/** Where the prepare node checks a call against its agent's `loopPolicy`. */
export interface SpinCheckSite {
  readonly state: AgentLoopStateType;
  readonly deps: AgentLoopDeps;
  readonly ended: Readonly<Record<string, PreparedCall>>;
  readonly call: ToolCallRequest;
  /** What this preparing spent so far, this call's hooks included: a spin failure carries it. */
  readonly spent: readonly UsageRecord[];
}

/** A prepared call as the agent's `identicalCalls` leaves it, against the visit's calls before it. */
export function preparedSpinChecked(site: SpinCheckSite, prepared: PreparedCall): PreparedCall {
  const { state, deps, spent } = site;
  const policy = deps.agent.loopPolicy;
  if (policy === undefined) return prepared;
  const earlier = earlierKeysOf(state, site.ended, site.call);
  return spinChecked(policy, earlier, prepared, { state, agent: deps.agent.name, spent });
}

/** How a call of the move ended, as `consecutiveErrors` counts it. */
function outcomeOf(prepared: PreparedCall, stored: StoredToolCall | undefined): SpinOutcome {
  // no stored result: its approver rejected it — the call was refused
  if (stored === undefined) return "refused";
  if (prepared.kind === "invalid") return "invalid";
  if (isSpinReply(prepared)) return "refused";
  switch (stored.data?.status) {
    case ToolDataStatus.Refused:
      return "refused";
    case ToolDataStatus.Error:
      return "error";
    default:
      return "ok";
  }
}

/** The move's prepared calls in call order, each with its entry for the `spinLog`. */
function moveCallsOf(
  state: AgentLoopStateType,
): { readonly callId: string; readonly prepared: PreparedCall; readonly entry: SpinEntry }[] {
  return callsOf(state.move).flatMap((call) => {
    const prepared = state.prepared[call.callId];
    if (prepared === undefined) return [];
    const outcome = outcomeOf(prepared, state.results[call.callId]);
    return [{ callId: call.callId, prepared, entry: { ...keyOf(prepared), outcome } }];
  });
}

/** The move's calls as the loop's `spinLog` keeps them, in call order: each prepared one, with how it ended. */
export const moveEntriesOf = (state: AgentLoopStateType): SpinEntry[] =>
  moveCallsOf(state).map((call) => call.entry);

/** The calls of `tool` that ended not ok in a row at the end of `log`. */
const streakOf = (log: readonly SpinEntry[], tool: string): number => {
  const own = log.filter((entry) => entry.tool === tool);
  const lastOk = own.findLastIndex((entry) => entry.outcome === "ok");
  return own.length - 1 - lastOk;
};

/** One call of the move under `consecutiveErrors`: its streak, a reminder from `remindAt`, a failure at `failAt`. */
function streakChecked(
  site: SpinSite,
  threshold: { readonly remindAt?: number; readonly failAt: number },
  call: ReturnType<typeof moveCallsOf>[number] & { readonly log: readonly SpinEntry[] },
  results: Record<string, StoredToolCall>,
): void {
  const { tool } = call.entry;
  const count = streakOf(call.log, tool);
  if (count >= threshold.failAt) {
    const reason = ToolSpinReason.ConsecutiveErrors;
    throw toolSpinError(site, { tool, reason, count }, threshold.failAt);
  }
  const stored = results[call.callId];
  if (threshold.remindAt === undefined || count < threshold.remindAt || stored === undefined)
    return;
  if (isSpinReply(call.prepared)) return;
  const reminder = spinErrorsReminder(tool, count, threshold.failAt);
  results[call.callId] = { ...stored, reminders: [...(stored.reminders ?? []), reminder] };
}

/**
 * The move's results with the `consecutiveErrors` reminders added, its entries for the `spinLog` —
 * or `LimitError.ToolSpin` at the first call whose streak reached `failAt`. A call the loop did not
 * run for a spin has its reminder already.
 */
export function collectedSpins(
  policy: ResolvedLoopPolicy,
  site: SpinSite,
): { readonly results: Record<string, StoredToolCall>; readonly entries: SpinEntry[] } {
  const { state } = site;
  const calls = moveCallsOf(state);
  const entries = calls.map((call) => call.entry);
  const results = { ...state.results };
  const threshold = policy.consecutiveErrors;
  if (threshold === undefined) return { results, entries };
  const log = [...state.spinLog];
  for (const call of calls) {
    log.push(call.entry);
    if (policy.ignoreTools.includes(call.entry.tool)) continue;
    streakChecked(site, threshold, { ...call, log }, results);
  }
  return { results, entries };
}
