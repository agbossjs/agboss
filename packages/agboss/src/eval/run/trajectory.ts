import { nameOf } from "../../components/name-of.js";
import type { ToolHandlerClass } from "../../components/decorators.js";
import { toolCallsOf, ToolCallStatus, type ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import { matchesPartial } from "../../testing/input-match.js";
import type {
  EvalToolExpectations,
  ExpectedToolCall,
  ToolInvariant,
} from "../suite/tool-expectations.js";

/**
 * `checkTrajectory()` at run time (#396 PR 2, #886): a case's `tools` against the tool calls of every
 * turn of its thread (`result.toolCalls` of each) — deterministic, no model, $0. A required tool needs
 * a call the tool ran (succeeded, failed or timed out) with the partial's arguments, in any turn; a
 * forbidden tool any call at all, in any turn, even one that never ran; an invariant holds on every
 * call with checked arguments, in every turn. A turn's own expectations (`turn(input, { tools })`)
 * are checked against that turn's calls alone.
 */

/** Calls the tool ran: neither refused before it (invalid, declined, blocked) nor answered for it. */
const RAN: ReadonlySet<ToolCallStatus> = new Set([
  ToolCallStatus.Succeeded,
  ToolCallStatus.Failed,
  ToolCallStatus.TimedOut,
  ToolCallStatus.Refused,
]);

/** Calls whose arguments no input check passed: the model's own, never the tool's input. */
const UNCHECKED: ReadonlySet<ToolCallStatus> = new Set([
  ToolCallStatus.InvalidArguments,
  ToolCallStatus.UnknownTool,
]);

const callsOf = (tool: ToolHandlerClass, calls: readonly ToolCallRecord[]) =>
  toolCallsOf(tool, calls) as readonly ToolCallRecord[];

function missingRequired(expected: ExpectedToolCall, calls: readonly ToolCallRecord[]): string[] {
  const ran = callsOf(expected.tool, calls).filter((call) => RAN.has(call.status));
  const { input: partial } = expected;
  const isMatched = ran.some(
    (call) => partial === undefined || matchesPartial(call.input, partial),
  );
  if (isMatched) return [];
  const name = nameOf(expected.tool);
  if (partial === undefined) return [`${name} not called (required)`];
  return [
    `${name} not called with ${JSON.stringify(partial)} (required; ${String(ran.length)} call(s))`,
  ];
}

function calledForbidden(tool: ToolHandlerClass, calls: readonly ToolCallRecord[]): string[] {
  const found = callsOf(tool, calls).length;
  return found === 0 ? [] : [`${nameOf(tool)} called (forbidden)`];
}

function brokenInvariant(invariant: ToolInvariant, calls: readonly ToolCallRecord[]): string[] {
  const checked = callsOf(invariant.tool, calls).filter((call) => !UNCHECKED.has(call.status));
  const broken = checked.filter((call) => !invariant.holds(call.input)).length;
  return broken === 0
    ? []
    : [`${nameOf(invariant.tool)}: ${String(broken)} call(s) break an invariant`];
}

/** Why the trajectory fails its expectations, one reason per broken expectation; none = it passes. */
export function trajectoryFailures(
  expectations: EvalToolExpectations | undefined,
  calls: readonly ToolCallRecord[],
): readonly string[] {
  if (expectations === undefined) return [];
  return [
    ...(expectations.required ?? []).flatMap((expected) => missingRequired(expected, calls)),
    ...(expectations.forbidden ?? []).flatMap((tool) => calledForbidden(tool, calls)),
    ...(expectations.invariants ?? []).flatMap((invariant) => brokenInvariant(invariant, calls)),
  ];
}

/** The tools a turn ran, each once, by name, sorted — what `--metamorphic` compares (#396 PR 7). */
export function ranToolNames(calls: readonly ToolCallRecord[]): readonly string[] {
  const names = calls
    .filter((call) => RAN.has(call.status))
    .map((call) => call.step.component.name);
  return [...new Set(names)].sort();
}

/** The tool calls of one turn of a case, by its place in the case's `turns` (from 0). */
export interface TurnToolCalls {
  readonly turn: number;
  readonly calls: readonly ToolCallRecord[];
}

/** The expectations a call in any one turn can break: all but `required`, which the whole thread meets. */
const bindingOf = (expectations: EvalToolExpectations): EvalToolExpectations => ({
  ...(expectations.forbidden === undefined ? {} : { forbidden: expectations.forbidden }),
  ...(expectations.invariants === undefined ? {} : { invariants: expectations.invariants }),
});

/** The case's expectations over every turn: `required` over all the calls, the rest turn by turn, naming the turn. */
function ofThread(
  expectations: EvalToolExpectations,
  turns: readonly TurnToolCalls[],
): readonly string[] {
  const all = turns.flatMap((one) => one.calls);
  const required = (expectations.required ?? []).flatMap((expected) =>
    missingRequired(expected, all),
  );
  const binding = bindingOf(expectations);
  const broken = turns.flatMap((one) =>
    trajectoryFailures(binding, one.calls).map((reason) =>
      turns.length > 1 ? `${reason} in turn ${String(one.turn)}` : reason,
    ),
  );
  return [...required, ...broken];
}

/**
 * Why the thread's trajectory fails (#886): the case's (and the suite's) `tools` over the calls of every
 * turn, then each turn's own `tools` over its calls alone; none = it passes.
 */
export function threadTrajectoryFailures(
  expectations: EvalToolExpectations | undefined,
  turns: readonly TurnToolCalls[],
  own: readonly (EvalToolExpectations | undefined)[],
): readonly string[] {
  const shared = expectations === undefined ? [] : ofThread(expectations, turns);
  const alone = turns.flatMap((one) =>
    trajectoryFailures(own[one.turn], one.calls).map(
      (reason) => `turn ${String(one.turn)}: ${reason}`,
    ),
  );
  return [...shared, ...alone];
}
