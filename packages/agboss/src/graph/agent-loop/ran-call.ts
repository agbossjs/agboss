import type { StagedFiles } from "../../files/staged-files.js";
import type { StepRecord } from "../../flow/context/execution-context.js";
import { ToolAnswerWithheldReason } from "../../infrastructure/execution-audit-log.repository.js";
import { InvalidToolOutputError, type AnyTool, type ToolOutput } from "../../tools/index.js";
import { offloadableOutput } from "./call-output.js";
import { closedCallOf, type CallClosing, type CallReminders } from "./call-reminders.js";
import type { AgentLoopDeps } from "./deps.js";
import { InterceptorFailure } from "./tool-hook-parts.js";
import type { ToolTask } from "./state.js";
import { afterCall, interceptorsOf } from "./tool-interception.js";
import type { ClosedResult } from "./tool-pii.js";
import { stoppedContent, ToolCallStopKind, type ToolCallStop } from "./tool-stops.js";
import {
  AnswerUnreadError,
  isStop,
  onAnswer,
  withheldOutput,
  withheldReminders,
  withheldResult,
} from "./withheld-answer.js";

/**
 * What becomes of a call after its tool returned (#384, #120, #1763): its `after` hooks, its files under the inline cap, its result
 * closed for the model. The tool has acted, so whatever fails here withholds the answer and the step goes on; a hook's
 * `block(reason)` is a decision and stops the call, and a cancel, a limit or a lost lease ends the step as anywhere.
 */

/** What a call that ran gave its model, its record and its step. */
export interface RanCall {
  readonly closed: ClosedResult;
  readonly step: StepRecord;
  readonly output?: ToolOutput<unknown>;
  readonly stop?: ToolCallStop;
  readonly reminders?: CallReminders;
}

/** The output through the `after` hooks, or the stop a hook decided; a hook that failed is an `AnswerUnreadError`. */
async function hookedOutput(
  deps: AgentLoopDeps,
  tool: AnyTool,
  task: ToolTask,
  output: ToolOutput<unknown>,
): ReturnType<typeof afterCall> {
  const reason = ToolAnswerWithheldReason.Interceptor;
  let failure: unknown;
  const keep = (error: unknown): void => {
    failure = error;
  };
  const scope = { agent: deps.agent.name, callId: task.callId };
  const given = { input: task.args, output };
  const call = await onAnswer(reason, () =>
    afterCall(interceptorsOf(deps, tool), tool, given, keep, scope),
  );
  if (call.kind !== "stopped" || call.stop.kind !== ToolCallStopKind.Failed) return call;
  if (isStop(failure, reason)) throw failure;
  throw new AnswerUnreadError([], new InterceptorFailure(call.stop.interceptor, failure), reason);
}

/** The call's end after its tool gave `output`; its files over the cap wait in `staged`. */
export async function ranCallOf(
  deps: AgentLoopDeps,
  task: ToolTask,
  closing: CallClosing,
  ran: {
    readonly output: ToolOutput<unknown>;
    readonly step: StepRecord;
    readonly staged: StagedFiles;
  },
): Promise<RanCall> {
  const { tool, set, callId, prepared } = closing;
  const { output, step, staged } = ran;
  // arguments that are no input of the tool: it never ran, and its error is all there is
  if (prepared.kind === "invalid")
    return { ...(await closedCallOf(closing, { output, isReply: false })), step, output };
  try {
    // nobody can repair a tool's output by calling again, and an error would invite just that
    if (output.kind === "error" && output.cause instanceof InvalidToolOutputError)
      throw new AnswerUnreadError([], output.cause, ToolAnswerWithheldReason.Output);
    const checked = await onAnswer(ToolAnswerWithheldReason.Files, () =>
      offloadableOutput(deps, output),
    );
    const call = await hookedOutput(deps, tool, task, checked);
    if (call.kind === "stopped") {
      const content = stoppedContent(call.stop);
      const closed = { content, piiTokens: {}, piiMasked: {}, isTruncated: false, usage: [] };
      return { closed, step, stop: call.stop };
    }
    const given = call.output;
    if (given.kind === "ok")
      await onAnswer(ToolAnswerWithheldReason.Files, () =>
        deps.inlineFiles?.offload(given.value, staged),
      );
    const ended = { output: given, hookGuides: call.guides, isReply: false };
    const { closed, reminders } = await closedCallOf(closing, ended);
    // Stryker disable next-line OptionalChaining: equivalent: withheldResult is the only setter of isWithheld: true and always populates withheld
    const told = closed.isWithheld ? withheldOutput(given, closed.withheld?.cause) : given;
    return { closed, step, output: told, reminders };
  } catch (error) {
    if (!(error instanceof AnswerUnreadError)) throw error;
    const closed = withheldResult(set, callId, error);
    const told = withheldOutput(output, error.cause);
    return { closed, step, output: told, reminders: withheldReminders(tool) };
  }
}
