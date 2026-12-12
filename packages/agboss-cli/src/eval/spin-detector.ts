import { createHash } from "node:crypto";
import { ToolCallStatus, type ToolCallRecord } from "@agboss/core";

/**
 * The tool-spin detector (#1525): a model stuck calling one tool with the same arguments again and
 * again, or failing on one tool call after call, found at $0 in a trajectory that was kept — whether
 * or not the agent declared `executionLimits.loopPolicy`. It reads structure only: a tool's name, a
 * SHA-256 digest of its arguments (never the arguments themselves) and how each call ended. The
 * calls of one agent visit are read together, in call order; two visits are never mixed.
 */

/** The code of a finding, and of the anomaly mark `eval score-traces --mark-anomalies` writes for it. */
export const TOOL_SPIN_CODE = "agent.tool-spin";
/** From this many calls of a tool with the same arguments in one visit, the visit spins. */
export const IDENTICAL_CALLS_THRESHOLD = 3;
/** From this many failed calls of a tool in a row (no success of it between) in one visit, the visit spins. */
export const CONSECUTIVE_ERRORS_THRESHOLD = 4;
/** What a finding advises. */
export const TOOL_SPIN_HINT = "Declare executionLimits.loopPolicy on @Agent";

/**
 * How a visit spun: the same call back to back (`identical-calls`), the same call again with other
 * calls between (`ping-pong`, `A(x) B(y) A(x) B(y) A(x)`), or one tool failing call after call
 * with whatever arguments (`consecutive-errors`).
 */
export type ToolSpinPattern = "identical-calls" | "ping-pong" | "consecutive-errors";

/** One spin of one visit: the agent (its node id), the tool, the pattern and how many calls it took. */
export interface ToolSpinFinding {
  readonly code: typeof TOOL_SPIN_CODE;
  readonly agent: string;
  readonly tool: string;
  readonly pattern: ToolSpinPattern;
  readonly count: number;
  readonly hint: typeof TOOL_SPIN_HINT;
}

/** One tool call as the detector reads it: its visit (any key that is the same for one visit only), agent, tool, status and arguments. */
export interface SpinCall {
  readonly visit: string;
  readonly agent: string;
  readonly tool: string;
  readonly status: ToolCallStatus;
  readonly input: unknown;
}

/** How a call counts for a failure streak: a success ends it, a failure adds to it, a neutral call does neither. */
type StreakEffect = "ok" | "failed" | "neutral";

/**
 * A failure is any call that did not give the model the tool's answer: it threw or timed out, the tool
 * is unknown, it refused or was declined, its arguments were invalid. An interceptor's reply (`Replied`)
 * is neutral: the model read no answer of the tool, yet the tool did not fail either (a `loopPolicy`
 * short-circuit is one). A blocked call (`Blocked`) is neutral too: it fails the step, so no call follows it.
 */
const STREAK_EFFECTS: Readonly<Record<ToolCallStatus, StreakEffect>> = {
  [ToolCallStatus.Succeeded]: "ok",
  [ToolCallStatus.Failed]: "failed",
  [ToolCallStatus.TimedOut]: "failed",
  [ToolCallStatus.UnknownTool]: "failed",
  [ToolCallStatus.Refused]: "failed",
  [ToolCallStatus.Declined]: "failed",
  [ToolCallStatus.InvalidArguments]: "failed",
  [ToolCallStatus.Replied]: "neutral",
  [ToolCallStatus.Blocked]: "neutral",
};

/** A value as JSON with every object's keys sorted: `{a:1,b:2}` and `{b:2,a:1}` read the same. */
function canonicalOf(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item: unknown) => canonicalOf(item)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value)
      .filter(([, field]) => field !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, field]) => `${JSON.stringify(key)}:${canonicalOf(field)}`).join(",")}}`;
  }
  return value === undefined ? "null" : JSON.stringify(value);
}

/** The SHA-256 of the arguments' canonical JSON: what two calls are compared by, the arguments never kept. */
export const argsDigestOf = (input: unknown): string =>
  createHash("sha256").update(canonicalOf(input)).digest("hex");

const finding = (
  agent: string,
  tool: string,
  pattern: ToolSpinPattern,
  count: number,
): ToolSpinFinding => ({ code: TOOL_SPIN_CODE, agent, tool, pattern, count, hint: TOOL_SPIN_HINT });

/** The same call three times or more in one visit: back to back, or with other calls between. */
function identicalOf(calls: readonly SpinCall[]): ToolSpinFinding[] {
  const positions = new Map<string, number[]>();
  for (const [index, call] of calls.entries()) {
    const key = JSON.stringify([call.tool, argsDigestOf(call.input)]);
    positions.set(key, [...(positions.get(key) ?? []), index]);
  }
  const found: ToolSpinFinding[] = [];
  for (const at of positions.values()) {
    const first = calls[at[0] ?? 0];
    if (first === undefined || at.length < IDENTICAL_CALLS_THRESHOLD) continue;
    const isBackToBack = at.every((index, nth) => nth === 0 || index === (at[nth - 1] ?? 0) + 1);
    found.push(
      finding(first.agent, first.tool, isBackToBack ? "identical-calls" : "ping-pong", at.length),
    );
  }
  return found;
}

/** One tool failing four times or more in a row in one visit, whatever its arguments: the longest streak per tool. */
function failingOf(calls: readonly SpinCall[]): ToolSpinFinding[] {
  const streaks = new Map<string, { readonly call: SpinCall; current: number; longest: number }>();
  for (const call of calls) {
    const streak = streaks.get(call.tool) ?? { call, current: 0, longest: 0 };
    streaks.set(call.tool, streak);
    const effect = STREAK_EFFECTS[call.status];
    if (effect === "ok") streak.current = 0;
    if (effect === "failed") streak.current += 1;
    streak.longest = Math.max(streak.longest, streak.current);
  }
  return [...streaks.values()]
    .filter((streak) => streak.longest >= CONSECUTIVE_ERRORS_THRESHOLD)
    .map((streak) =>
      finding(streak.call.agent, streak.call.tool, "consecutive-errors", streak.longest),
    );
}

/**
 * The spins of a trajectory, visit by visit in the order each visit first called a tool: a visit's
 * repeated calls (by their first call), then its failure streaks (by the tool's first call).
 */
export function detectSpins(calls: readonly SpinCall[]): ToolSpinFinding[] {
  const visits = new Map<string, SpinCall[]>();
  for (const call of calls) visits.set(call.visit, [...(visits.get(call.visit) ?? []), call]);
  return [...visits.values()].flatMap((visit) => [...identicalOf(visit), ...failingOf(visit)]);
}

/** A visit's key: its node, its pass through the node and its item in a per-item launch. */
export const visitKeyOf = (
  nodeId: string,
  visitNumber: number,
  itemIndex: number | undefined,
): string => JSON.stringify([nodeId, visitNumber, itemIndex ?? null]);

/** The spins of an execution's own tool calls (`record.toolCalls`): a child's calls are in its own record. */
export function detectToolSpins(calls: readonly ToolCallRecord[]): ToolSpinFinding[] {
  return detectSpins(
    calls.map((call) => ({
      visit: visitKeyOf(call.step.nodeId, call.step.visitNumber, call.step.itemIndex),
      agent: call.step.nodeId,
      tool: call.step.component.name,
      status: call.status,
      input: call.input,
    })),
  );
}
