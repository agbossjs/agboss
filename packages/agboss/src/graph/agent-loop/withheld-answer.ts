import { z } from "zod";
import { handedOverOf } from "../../app/handed-over.js";
import { DryRunInterceptedSignal } from "../../app/dry-run-scope.js";
import { PiiError } from "../../core/error-families/limit-errors.js";
import type { UsageRecord } from "../../finops/usage.js";
import { currentFrame } from "../../flow/context/frame.js";
import { nodeEventOf } from "../../flow/observers/execution-event.js";
import { passesThrough } from "../../flow/runtime/errors.js";
import type { RagCallBody } from "../../flow/runtime/rag-calls.js";
import { ToolAnswerWithheldReason } from "../../infrastructure/execution-audit-log.repository.js";
import { isStoreOutcomeUnknown } from "../../infrastructure/store-call-timeout.js";
import { meshLimitBodyOf } from "../../mesh/mesh-wire.js";
import type { PiiPolicySet } from "../../pii/policy-set.js";
import { withheldAnswerMessage } from "../../prompts/agents.js";
import { ToolTimeoutError, type AnyTool, type ToolOutput } from "../../tools/index.js";
import type { CallReminders } from "./call-reminders.js";
import type { AgentLoopDeps } from "./deps.js";
import type { ToolTask } from "./state.js";
import type { GuardedCall } from "./call-records.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import type { FrameworkLog, LogAttributes } from "../../infrastructure/logger.js";
import { InvalidToolOutputError } from "../../tools/index.js";
import { namesOfSchema } from "../../pii/object-keys.js";
import { pathOf } from "../../dto/errors.js";
import { InterceptorFailure } from "./tool-hook-parts.js";
import { ToolDataStatus } from "./tool-data.js";
import type { ClosedResult } from "./tool-pii.js";
import { adviceOf } from "./withheld-advice.js";

/**
 * A tool's answer that could not be made ready for its model (#1763): a detector, a hook after the tool, a file of the answer, a
 * guardrail or a store failed. The tool has run — a payment is made — so the step does not fail: its retry or its `.onError` would
 * do the work again. Nobody gets the answer: the model reads that the call ran and must not be repeated, everyone else a
 * placeholder. Nothing is tried a second time.
 */

/** What failed after the tool ran, what it spent, and never what the answer said. */
export class AnswerUnreadError extends Error {
  override name = "AnswerUnreadError";

  constructor(
    readonly usage: readonly UsageRecord[],
    cause: unknown,
    readonly reason: ToolAnswerWithheldReason = ToolAnswerWithheldReason.Detection,
  ) {
    super("a tool's answer could not be made ready for its model", { cause });
  }
}

/** The reasons whose work calls the file store: a call to it is never leased, so one of unknown outcome hands nothing over. */
const OF_FILES: ReadonlySet<ToolAnswerWithheldReason> = new Set([
  ToolAnswerWithheldReason.Files,
  ToolAnswerWithheldReason.FileStore,
]);

/** Whether the execution ends with `error`: a cancel, a limit, a hold, a lost lease. The tool's own timeout is no end of it. */
export function isStop(error: unknown, reason: ToolAnswerWithheldReason): boolean {
  const signal = currentFrame()?.execution.signal;
  if (passesThrough(error) || error instanceof DryRunInterceptedSignal) return true;
  if (handedOverOf(error, signal) !== undefined) return true;
  if (isStoreOutcomeUnknown(error) && !OF_FILES.has(reason)) return true;
  return signal?.aborted === true && !(signal.reason instanceof ToolTimeoutError);
}

/** What an error says it spent, when it says so. */
function usageOfError(error: unknown): readonly UsageRecord[] {
  const usage: unknown = error instanceof Error ? Reflect.get(error, "usage") : undefined;
  return Array.isArray(usage) ? (usage as UsageRecord[]) : [];
}

/** What `work` on a tool's answer gives; an `AnswerUnreadError` when it failed, a refusal by a block rule and a stop as they are. */
export async function onAnswer<TResult>(
  reason: ToolAnswerWithheldReason,
  work: () => Promise<TResult> | TResult,
): Promise<TResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AnswerUnreadError || error instanceof PiiError.Refused) throw error;
    if (isStop(error, reason)) throw error;
    throw new AnswerUnreadError(usageOfError(error), error, reason);
  }
}

/** What a detection of a tool's answer gives (`onAnswer`). */
export const readAnswer = <TResult>(detect: () => Promise<TResult>): Promise<TResult> =>
  onAnswer(ToolAnswerWithheldReason.Detection, detect);

/** What stands for a withheld answer in the call's record, its event, its spans and its searches. */
export const ANSWER_WITHHELD = "<withheld: the tool ran, its answer could not be made ready>";

/**
 * What stands for the output of the call, of the same kind, with what to do about its `failure` when that is known; a limit of the
 * mesh behind it still ends the step.
 */
export function withheldOutput(
  output: ToolOutput<unknown> | undefined,
  failure?: unknown,
): ToolOutput<unknown> {
  const advice = adviceOf(failure);
  if (output?.kind === "refused") return { kind: "refused", reason: ANSWER_WITHHELD };
  if (output?.kind !== "error")
    return {
      kind: "ok",
      value: advice === undefined ? ANSWER_WITHHELD : `${ANSWER_WITHHELD}: ${advice}`,
    };
  const { cause } = output;
  const isKept = cause instanceof ToolTimeoutError || meshLimitBodyOf(cause) !== undefined;
  return { kind: "error", message: ANSWER_WITHHELD, ...(isKept ? { cause } : {}) };
}

/** The closed result of a call whose answer is withheld: the model reads this text, and no detector is asked about it. */
export function withheldResult(
  set: PiiPolicySet | undefined,
  callId: string,
  failure: Pick<AnswerUnreadError, "usage" | "reason" | "cause">,
): ClosedResult {
  const content = withheldAnswerMessage(callId, failure.reason);
  return {
    content,
    piiTokens: {},
    piiMasked: set === undefined ? {} : { [set.maskCacheKeyOf(content, true)]: content },
    usage: failure.usage,
    isTruncated: false,
    isWithheld: true,
    withheld: { reason: failure.reason, cause: failure.cause },
  };
}

/** The frame of a call whose answer is withheld: the tool ran, and nothing of its own — no guide of it either — reaches the model. */
export const withheldReminders = (tool: Pick<AnyTool, "name">): CallReminders => ({
  data: { origin: `tool:${tool.name}`, status: ToolDataStatus.Ok },
});

/** A call after its tool ran: what it closed for the model and what the tool gave. */
export interface EndedAnswer {
  readonly closed: ClosedResult;
  readonly output?: ToolOutput<unknown>;
  readonly reminders?: CallReminders;
}

/** The call with its answer withheld: no file, no guide of the tool's, and a placeholder where its output stood. */
export function withheldCall<TCall extends EndedAnswer>(
  tool: Pick<AnyTool, "name">,
  call: TCall,
  closed: ClosedResult,
): TCall {
  const output = withheldOutput(call.output, closed.withheld?.cause);
  const told = { output, reminders: withheldReminders(tool) };
  return { ...call, closed, ...told };
}

/**
 * The call and its record, its files written to the store: an answer that no record can be made of, or whose files cannot be kept,
 * is withheld and recorded so. What the store took before it failed is owned by the root execution, whose erasure finds it.
 */
export async function savedOrWithheld(
  deps: Pick<AgentLoopDeps, "pii">,
  tool: Pick<AnyTool, "name">,
  task: Pick<ToolTask, "callId" | "piiKey" | "prepared">,
  call: GuardedCall,
  ending: {
    readonly recordOf: (call: GuardedCall) => ToolCallRecord;
    readonly save: () => Promise<void>;
  },
): Promise<{ readonly ended: GuardedCall; readonly record: ToolCallRecord }> {
  // only the answer of a tool that ran can be withheld: any other call has done nothing yet
  if (task.prepared.kind !== "ready" || call.output === undefined)
    return { ended: call, record: ending.recordOf(call) };
  try {
    const record = await onAnswer(ToolAnswerWithheldReason.Processing, () => ending.recordOf(call));
    const isCleared = call.closed.isWithheld !== true && call.closed.refusal === undefined;
    if (isCleared) await onAnswer(ToolAnswerWithheldReason.FileStore, ending.save);
    return { ended: call, record };
  } catch (error) {
    if (!(error instanceof AnswerUnreadError)) throw error;
    const { reason, cause } = error;
    // what the call spent is counted already; its files, their texts and their tokens go with the answer
    const { usage } = call.closed;
    const closed = withheldResult(deps.pii?.withFieldKey(task.piiKey), task.callId, {
      ...{ usage, reason, cause },
    });
    const { step, output, decisions } = call;
    const kept = { closed, step, output, ...(decisions === undefined ? {} : { decisions }) };
    const ended = withheldCall(tool, kept, closed);
    return { ended, record: ending.recordOf(ended) };
  }
}

/** The searches of a withheld call: each with its knowledge base and the number of its passages, none of them and no query. */
export const withheldSearches = (searches: readonly RagCallBody[]): readonly RagCallBody[] =>
  searches.map((search) => ({
    ...search,
    query: ANSWER_WITHHELD,
    results: search.results.map(() => ({ text: ANSWER_WITHHELD, source: ANSWER_WITHHELD })),
  }));

/** What an error is called, for the log: its name, never its message, which may quote the answer. */
export const nameOf = (error: unknown): string => {
  const inner = error instanceof InterceptorFailure ? error.error : error;
  return inner instanceof Error ? inner.name : typeof inner;
};

/** What is wrong with an output: each place and check, a name the DTO does not declare as `?`, since the tool's data may be a key. */
function issuesOf(tool: Pick<AnyTool, "output">, { issues }: InvalidToolOutputError): string {
  const names = namesOfSchema(z.toJSONSchema(tool.output, { unrepresentable: "any" }));
  const shown = (part: PropertyKey): PropertyKey =>
    typeof part === "number" || names.has(String(part)) ? part : "?";
  return issues.map(({ path, code }) => `${pathOf(path.map(shown))}: ${code}`).join("; ");
}

/** What the log says of the failure: its name, the interceptor or the places of the output it is about. */
function failureOf(tool: Pick<AnyTool, "output">, cause: unknown): LogAttributes {
  const error = nameOf(cause);
  if (cause instanceof InterceptorFailure) return { error, interceptor: cause.interceptor };
  if (cause instanceof InvalidToolOutputError) return { error, issues: issuesOf(tool, cause) };
  const advice = adviceOf(cause);
  return { error, ...(advice === undefined ? {} : { advice }) };
}

/** Tells the log, the audit log, the observers and the metrics: the tool, the call and what failed, never the answer. */
export function reportWithheld(
  log: FrameworkLog | undefined,
  tool: Pick<AnyTool, "name" | "output">,
  callId: string,
  closed: ClosedResult,
): void {
  const frame = currentFrame();
  if (frame === undefined) return;
  const { name } = tool;
  const { reason = ToolAnswerWithheldReason.Processing, cause } = closed.withheld ?? {};
  const event = nodeEventOf(frame);
  const { executionId, tenantId } = event;
  log?.error(
    "tool.answer-withheld",
    `the tool "${name}" ran, and its answer is withheld from its model (${reason}): ${nameOf(cause)}`,
    { executionId, tenantId, attributes: { tool: name, reason, ...failureOf(tool, cause) } },
  );
  frame.execution.lease?.recordToolAnswerWithheld?.({ event, tool: name, callId, reason });
}
