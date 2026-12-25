import { OutboundCallError } from "../../core/error-families/effect-errors.js";
import { McpError } from "../../core/error-families/remote-errors.js";
import { repeatUnknownOutcomeMessage, repeatWithheldMessage } from "../../prompts/agents.js";
import { HAS_RUN, type AnyTool, type ToolOutput } from "../../tools/index.js";
import type { AgentLoopDeps, ToolCallRequest } from "./deps.js";
import { argsDigestOf } from "./move-entries.js";
import type { AgentLoopStateType, PreparedCall } from "./state.js";
import type { UnsettledCallEntry } from "./tool-data.js";

/** What a prepared call is of: its tool and the arguments the model gave (#1295c). */
export const callIdentityOf = (
  call: ToolCallRequest,
): Pick<PreparedCall, "tool" | "argsDigest"> => ({
  tool: call.tool,
  argsDigest: argsDigestOf(call.args),
});

/** Canonical digest of `args`, applying schema defaults when `tool.input` parses cleanly (#1843). */
export function normalizedArgsDigestOf(
  args: Readonly<Record<string, unknown>>,
  input?: AnyTool["input"],
): string {
  if (input === undefined) return argsDigestOf({ ...args });
  const parsed = input.safeParse(args);
  if (parsed.success && typeof parsed.data === "object" && parsed.data !== null)
    return argsDigestOf(parsed.data as Record<string, unknown>);
  return argsDigestOf({ ...args });
}

type ReadyCall = Extract<PreparedCall, { readonly kind: "ready" }>;

const entryCallIdsOf = (entry: UnsettledCallEntry): readonly string[] =>
  entry.callIds !== undefined && entry.callIds.length > 0
    ? entry.callIds
    : entry.callId === undefined
      ? []
      : [entry.callId];

const isSettledNotExecuted = async (
  entry: UnsettledCallEntry,
  deps: AgentLoopDeps,
): Promise<boolean> => {
  if (entry.why !== "unknown-outcome" || deps.isCallNotExecuted === undefined) return false;
  const ids = entryCallIdsOf(entry);
  if (ids.length === 0) return false;
  for (const id of ids) {
    if (!(await deps.isCallNotExecuted(id))) return false;
  }
  return true;
};

const refusalFor = (prepared: ReadyCall, entry: UnsettledCallEntry): PreparedCall => {
  const { tool, args, from, argsDigest, remote } = prepared;
  const isWithheld = entry.why === "withheld";
  return {
    tool,
    argsDigest,
    args,
    from,
    ...(remote === undefined ? {} : { remote }),
    kind: "replied",
    message: isWithheld
      ? repeatWithheldMessage(tool)
      : repeatUnknownOutcomeMessage(tool, entry.callId),
    repeatRefusal: {
      code: isWithheld ? "tool.repeat-withheld" : "tool.repeat-unknown-outcome",
      why: entry.why,
      ...(entry.callId === undefined ? {} : { callId: entry.callId }),
    },
  };
};

/**
 * Refuses a ready call that repeats an unsettled unknown or withheld call on canonical-equal
 * arguments (#1843). An outbound call settled as not executed may be retried (all calls when a
 * tool left more than one unknown call).
 */
export async function repeatGuardChecked(
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
  prepared: PreparedCall,
  tool?: AnyTool,
): Promise<PreparedCall> {
  if (prepared.kind !== "ready" || state.unsettledCalls.length === 0) return prepared;
  const digest = normalizedArgsDigestOf(prepared.args, tool?.input);
  for (const entry of state.unsettledCalls) {
    if (entry.tool !== prepared.tool || entry.argsDigest !== digest) continue;
    if (await isSettledNotExecuted(entry, deps)) continue;
    return refusalFor(prepared, entry);
  }
  return prepared;
}

const errorUnknownCallOf = (cause: unknown): { readonly callId?: string } | undefined => {
  if (cause instanceof OutboundCallError.Unreconciled) return { callId: cause.idempotencyKey };
  if (cause instanceof McpError.Unavailable && cause.isNotExecuted !== true) return {};
  if (cause instanceof McpError.Contract && cause.message === HAS_RUN) return {};
  return undefined;
};

const collectCallIds = (
  fromError: { readonly callId?: string } | undefined,
  outboundUnknown: ReadonlyMap<string, string> | undefined,
): string[] => {
  const ids = new Set<string>();
  if (fromError?.callId !== undefined) ids.add(fromError.callId);
  for (const id of outboundUnknown?.values() ?? []) {
    if (id !== "") ids.add(id);
  }
  return [...ids];
};

/** Whether the tool call left one or more outbound calls whose outcome is unknown (#1843). */
export function unknownCallOf(
  output: ToolOutput<unknown> | undefined,
  outboundUnknown: ReadonlyMap<string, string> | undefined,
): { readonly callId?: string; readonly callIds?: readonly string[] } | undefined {
  const fromError = output?.kind === "error" ? errorUnknownCallOf(output.cause) : undefined;
  const all = collectCallIds(fromError, outboundUnknown);
  if (all.length === 0)
    return fromError === undefined && (outboundUnknown?.size ?? 0) === 0 ? undefined : {};
  return all.length === 1 ? { callId: all[0] } : { callId: all[0], callIds: all };
}
