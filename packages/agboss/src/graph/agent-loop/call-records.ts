import { StepError } from "../../core/error-families/step-errors.js";
import { redactedFilesIn } from "../../a2a/files/a2a-file-scrub.js";
import { errorRecordOf, type ErrorRecord } from "../../core/error-record.js";
import type { StepRecord } from "../../flow/context/execution-context.js";
import { currentFrame, toolCallFrameOf, type LoopProgress } from "../../flow/context/frame.js";
import { stepRecordOf } from "../../flow/observers/execution-event.js";
import { bareRecordOf, ComponentKind, type ComponentRecord } from "../../flow/runtime/records.js";
import { ToolCallStatus, type ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import { toolRecordOf } from "../../flow/runtime/tool-keys.js";
import { ToolTimeoutError, type AnyTool, type ToolOutput } from "../../tools/index.js";
import type { InvalidToolCallRequest } from "./deps.js";
import type { CallReminders } from "./call-reminders.js";
import type { StoredToolFiles } from "./state.js";
import type { ClosedResult } from "./tool-pii.js";
import type { GuardrailDecisionRecord } from "../../flow/runtime/step-records.js";
import type { PiiTokenMap } from "../../pii/tokens.js";
import { ToolCallStopKind, type ToolCallStop } from "./tool-stops.js";
import type { ToolCallRemote } from "../../mesh/mesh-call.js";

/**
 * The records of an agent's tool calls (#395): each call's step — the agent's visit with the call's
 * id, its tool as the component — what it was called with and how it ended. Made where the call
 * ends: its task, its declined approval, the move boundary for an unparsable one.
 */

/** When a call started and ended (the application's `Clock`). */
export interface CallTimes {
  readonly startedAt: Date;
  readonly endedAt: Date;
}

/**
 * The call's step: the current step's (the agent's visit) with the call's id and key, the loop's
 * progress and the tool as its component; an agent loop run on its own has no step — a bare one.
 */
export function callStepOf(
  component: ComponentRecord,
  callId: string,
  progress: LoopProgress,
  agent: string,
): StepRecord {
  const frame = currentFrame();
  if (frame === undefined)
    return {
      component,
      nodeId: agent,
      visitNumber: 1,
      copyNumber: 1,
      itemIndex: undefined,
      idempotencyKey: callId,
      callId,
      ...progress,
    };
  const step = frame.step.callId === callId ? frame.step : toolCallFrameOf(frame, callId).step;
  return { ...stepRecordOf(step), ...progress, component };
}

/**
 * A guarded call: its result for the model, how its interceptors ended it (#384) and what the tool
 * gave — none when it was refused, answered by an interceptor or stopped — and its step (#395).
 */
export interface GuardedCall {
  /** The files of the result its model reads, and the transcriptions made for them (#899). */
  readonly files?: StoredToolFiles;
  readonly transcripts?: Readonly<Record<string, string>>;
  /** The tokens its files' masked transcriptions introduced, and the guardrails' decisions on them. */
  readonly tokens?: PiiTokenMap;
  readonly decisions?: readonly GuardrailDecisionRecord[];
  readonly closed: ClosedResult;
  readonly step: StepRecord;
  readonly output?: ToolOutput<unknown>;
  /** An interceptor's `reply` message: the tool never ran. */
  readonly replied?: string;
  readonly stop?: ToolCallStop;
  /** Its trusted guides and its data's frame (#1527); none for a stopped call (the step fails). */
  readonly reminders?: CallReminders;
}

const timesOf = (times: CallTimes): Pick<ToolCallRecord, "startedAt" | "endedAt"> => ({
  startedAt: times.startedAt.toISOString(),
  endedAt: times.endedAt.toISOString(),
});

/** How a call that ran (or was refused) ended. */
export interface EndedCall {
  readonly tool: AnyTool;
  readonly step: StepRecord;
  readonly args: unknown;
  /** The tool's output; `undefined` when a PII rule refused the call before it ran. */
  readonly output?: ToolOutput<unknown>;
  /** The PII refusal of its arguments or its result (#120). */
  readonly refusal?: ErrorRecord;
  /** An interceptor's `reply` message (#384): the tool never ran. */
  readonly replied?: string;
  /** How an interceptor stopped it (#384): the tool never ran. */
  readonly stop?: ToolCallStop;
  readonly isResultTruncated: boolean;
  /** The remote execution it ran, as a trusted peer reported it (#398 PR 2, C8). */
  readonly remote?: ToolCallRemote;
}

/** A call its interceptors ended before the tool ran (#384); `undefined` when they did not. */
function interceptedOf(
  call: EndedCall,
): Pick<ToolCallRecord, "status" | "output" | "error"> | undefined {
  if (call.replied !== undefined) return { status: ToolCallStatus.Replied, output: call.replied };
  const { stop } = call;
  if (stop === undefined) return undefined;
  if (stop.kind === ToolCallStopKind.Failed)
    return { status: ToolCallStatus.Failed, output: undefined, error: errorRecordOf(stop.reason) };
  // not `...stop`: its `kind` would stand where the error's own `kind` is
  const blocked = {
    agent: call.step.nodeId,
    tool: call.tool.name,
    interceptor: stop.interceptor,
    reason: stop.reason,
  };
  const error = errorRecordOf(new StepError.ToolBlocked({ ...blocked, usage: [] }));
  return { status: ToolCallStatus.Blocked, output: undefined, error };
}

/** The status, output and error of a call whose arguments passed the tool's input check. */
function outcomeOf(call: EndedCall): Pick<ToolCallRecord, "status" | "output" | "error"> {
  if (call.refusal !== undefined)
    return { status: ToolCallStatus.Failed, output: undefined, error: call.refusal };
  const { output } = call;
  if (output?.kind === "ok") return { status: ToolCallStatus.Succeeded, output: output.value };
  if (output?.kind === "refused")
    return {
      status: ToolCallStatus.Refused,
      output: undefined,
      error: errorRecordOf(output.reason),
    };
  return failedOutcomeOf(output);
}

/** The status and error of a call that failed (its tool threw, ran out of time or gave no output). */
function failedOutcomeOf(
  output: Extract<ToolOutput<unknown>, { readonly kind: "error" }> | undefined,
): Pick<ToolCallRecord, "status" | "output" | "error"> {
  const cause = output?.cause;
  const status =
    cause instanceof ToolTimeoutError ? ToolCallStatus.TimedOut : ToolCallStatus.Failed;
  return { status, output: undefined, error: errorRecordOf(cause ?? output?.message ?? "") };
}

/** A record with its input and output as a file descriptor is shown: never its bytes (#899 §0). */
const withFilesShown = (record: ToolCallRecord): ToolCallRecord => ({
  ...record,
  input: redactedFilesIn(record.input),
  output: redactedFilesIn(record.output),
});

/** The record of a call that reached its task. */
export function endedCallRecordOf(call: EndedCall, times: CallTimes): ToolCallRecord {
  return withFilesShown(unscrubbedCallRecordOf(call, times));
}

function unscrubbedCallRecordOf(call: EndedCall, times: CallTimes): ToolCallRecord {
  const base = {
    step: call.step,
    isResultTruncated: call.isResultTruncated,
    ...timesOf(times),
    ...(call.remote === undefined ? {} : { remote: call.remote }),
  };
  const intercepted = interceptedOf(call);
  if (intercepted !== undefined) return { ...base, input: call.args, ...intercepted };
  const input = call.tool.input.safeParse(call.args);
  if (!input.success)
    return {
      ...base,
      input: call.args,
      output: undefined,
      status: ToolCallStatus.InvalidArguments,
      error: errorRecordOf(call.output?.kind === "error" ? call.output.message : ""),
    };
  return { ...base, input: input.data, ...outcomeOf(call) };
}

/** The record of a call its approval declined: it never ran. */
export function declinedCallRecordOf(step: StepRecord, args: unknown, at: Date): ToolCallRecord {
  const times = { startedAt: at, endedAt: at };
  return {
    step,
    input: args,
    output: undefined,
    status: ToolCallStatus.Declined,
    isResultTruncated: false,
    ...timesOf(times),
  };
}

/** The record of a call whose arguments were no JSON: it never ran. */
export function unreadCallRecordOf(
  call: InvalidToolCallRequest,
  tool: AnyTool | undefined,
  progress: LoopProgress,
  site: { readonly agent: string; readonly at: Date },
): ToolCallRecord {
  const component =
    tool === undefined ? bareRecordOf(call.tool, ComponentKind.Tool) : toolRecordOf(tool);
  return {
    step: callStepOf(component, call.callId, progress, site.agent),
    input: call.args,
    output: undefined,
    status: ToolCallStatus.InvalidArguments,
    error: errorRecordOf(call.problem),
    isResultTruncated: false,
    ...timesOf({ startedAt: site.at, endedAt: site.at }),
  };
}

/** The record of a call to a tool the agent does not have (#395 S6): it never ran. */
export function unknownToolCallRecordOf(
  call: { readonly callId: string; readonly tool: string; readonly args: unknown },
  progress: LoopProgress,
  site: { readonly agent: string; readonly at: Date; readonly content: string },
): ToolCallRecord {
  const component = bareRecordOf(call.tool, ComponentKind.Tool);
  return {
    step: callStepOf(component, call.callId, progress, site.agent),
    input: call.args,
    output: undefined,
    status: ToolCallStatus.UnknownTool,
    error: errorRecordOf(site.content),
    isResultTruncated: false,
    ...timesOf({ startedAt: site.at, endedAt: site.at }),
  };
}
