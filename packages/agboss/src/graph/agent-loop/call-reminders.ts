import { lazyLoad } from "../../infrastructure/clock.js";
import type { AnyTool, ToolOutput } from "../../tools/index.js";
import type { PiiTokenMap } from "../../pii/tokens.js";
import type { PiiPolicySet } from "../../pii/policy-set.js";
import { closedResult, type ClosedResult } from "./tool-pii.js";
import {
  AnswerUnreadError,
  onAnswer,
  withheldReminders,
  withheldResult,
} from "./withheld-answer.js";
import { ToolAnswerWithheldReason } from "../../infrastructure/execution-audit-log.repository.js";
import type { Bytes } from "../../units/index.js";
import type { PreparedCall } from "./state.js";
import { ToolDataStatus, type StoredToolData } from "./tool-data.js";
import { remoteKindOf } from "./tool-error-hooks.js";

/**
 * What a guarded call keeps for its model besides its data (#1527): its trusted guides in the order
 * they were given — the `before` hooks' (kept with the prepared call across an approval), the
 * tool's own, the `after` or error hooks' — each bounded by the tool's `maxResultSize`, and how its
 * data ended for the `<tool-data>` frame. A result the PII policies refused keeps no guide: nothing
 * of a refused call reaches the model but the refusal.
 */

/** The guides and the data's frame of one ended call. */
export interface CallReminders {
  readonly reminders?: readonly string[];
  readonly data: StoredToolData;
}

/** Each guide cut to `maxResultSize` with the truncation marker, as a result is (#336). */
async function boundedGuides(guides: readonly string[], maxResultSize: Bytes): Promise<string[]> {
  if (guides.length === 0) return [];
  const { boundedText } = await lazyLoad(import("./tool-result-size.js"));
  return guides.map((guide) => {
    const { kept, marker } = boundedText(guide, maxResultSize);
    return `${kept}${marker}`;
  });
}

/** Who gave the data: a remote server or agent behind a failure, else the tool itself. */
function originOf(tool: Pick<AnyTool, "name">, output: ToolOutput<unknown> | undefined): string {
  const remote = output?.kind === "error" ? remoteKindOf(output.cause) : undefined;
  return `${remote ?? "tool"}:${tool.name}`;
}

/** How a call's data ended: refused by its tool, failed, or a result. */
function statusOf(output: ToolOutput<unknown> | undefined): ToolDataStatus {
  if (output?.kind === "error") return ToolDataStatus.Error;
  return output?.kind === "refused" ? ToolDataStatus.Refused : ToolDataStatus.Ok;
}

/** The frame of a call the PII policies refused before it ran: the tool's, an error. */
export const refusedByPolicyData = (tool: Pick<AnyTool, "name">): StoredToolData => ({
  origin: `tool:${tool.name}`,
  status: ToolDataStatus.Error,
});

/** What one ended call carries for its model. */
export interface EndedCallGuides {
  readonly prepared: PreparedCall;
  /** What its tool gave after its hooks; none when an interceptor answered or the policies refused. */
  readonly output?: ToolOutput<unknown>;
  /** The guides its `after` or error hooks attached. */
  readonly hookGuides?: readonly string[];
  /** Whether the PII policies refused its result. */
  readonly isRefusedByPolicy: boolean;
}

/** The guides a prepared call keeps: a ready call's `before` hooks', a spin's reminder (#1525). */
const preparedGuidesOf = (prepared: PreparedCall): readonly string[] =>
  prepared.kind === "ready" || prepared.kind === "replied" ? (prepared.guides ?? []) : [];

/** How the call's data ended: a call the loop did not run for a spin (#1525) is refused, as a tool's own refusal reads. */
const endedStatusOf = (prepared: PreparedCall, output: ToolOutput<unknown> | undefined) =>
  prepared.kind === "replied" && prepared.spin === true ? ToolDataStatus.Refused : statusOf(output);

/** The guides and the frame of an ended call. */
export async function callRemindersOf(
  tool: Pick<AnyTool, "name">,
  ended: EndedCallGuides,
  maxResultSize: Bytes,
): Promise<CallReminders> {
  const { prepared, output, isRefusedByPolicy } = ended;
  if (isRefusedByPolicy) return { data: refusedByPolicyData(tool) };
  const data = { origin: originOf(tool, output), status: endedStatusOf(prepared, output) };
  const own = output !== undefined && output.kind !== "error" ? output.guide : undefined;
  const guides = [
    ...preparedGuidesOf(prepared),
    ...(own === undefined ? [] : [own]),
    ...(ended.hookGuides ?? []),
  ];
  const reminders = await boundedGuides(guides, maxResultSize);
  return reminders.length === 0 ? { data } : { reminders, data };
}

/** Where a call's result is closed: its policies, its tool, how it was prepared, its bound. */
export interface CallClosing {
  readonly set: PiiPolicySet | undefined;
  /** The tokens the execution has: a value that has one keeps it. */
  readonly known: PiiTokenMap;
  readonly tool: AnyTool;
  readonly prepared: PreparedCall;
  readonly maxResultSize: Bytes;
  readonly callId: string;
}

/** What the call gave: its tool's output after its hooks, or an interceptor's reply. */
export interface ClosingOutput {
  readonly output: ToolOutput<unknown>;
  readonly hookGuides?: readonly string[];
  /** An interceptor's `reply` text: no output DTO, no guide of the tool's. */
  readonly isReply: boolean;
}

/**
 * The closed result; withheld when a tool's answer could not be read, masked or written as text (#1763). A failure on an
 * interceptor's reply, or on arguments that are no input of the tool, fails the step: no tool ran.
 */
async function closedOrWithheld(closing: CallClosing, given: ClosingOutput): Promise<ClosedResult> {
  const { set, known, tool, maxResultSize, callId, prepared } = closing;
  try {
    const from = given.isReply ? undefined : tool;
    return await onAnswer(ToolAnswerWithheldReason.Processing, () =>
      closedResult(set, from, given.output, maxResultSize, known),
    );
  } catch (error) {
    if (!(error instanceof AnswerUnreadError)) throw error;
    if (given.isReply || prepared.kind === "invalid") throw error.cause;
    return withheldResult(set, callId, error);
  }
}

/** The call's result closed for its model (#120, #336) and its guides and frame (#1527). */
export async function closedCallOf(
  closing: CallClosing,
  given: ClosingOutput,
): Promise<{ readonly closed: ClosedResult; readonly reminders: CallReminders }> {
  const { tool, prepared, maxResultSize } = closing;
  const closed = await closedOrWithheld(closing, given);
  // nothing of the tool's own reaches the model, its guide neither (#1763)
  if (closed.isWithheld === true) return { closed, reminders: withheldReminders(tool) };
  const isRefusedByPolicy = closed.refusal !== undefined;
  const ended = given.isReply
    ? { prepared, isRefusedByPolicy }
    : { prepared, output: given.output, hookGuides: given.hookGuides ?? [], isRefusedByPolicy };
  return { closed, reminders: await callRemindersOf(tool, ended, maxResultSize) };
}
