import { createHash, randomBytes } from "node:crypto";
import { neutralizedToolText } from "../../tools/index.js";
import { systemReminderBlock, toolDataBlock } from "../../prompts/reminders.js";
import { ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { AgentLoopDeps, ToolCallRequest } from "./deps.js";
import type { AgentLoopStateType, StoredToolCall } from "./state.js";
import { ToolDataStatus } from "./tool-data.js";

/**
 * The tool messages of one move as its model reads them (#1527). Every content — a result, an error,
 * a rejection — has its frame tags neutralized, always: a tool's data never opens a reminder. Until
 * the loop's first trusted guide nothing else changes. The move that brings the first guide mints the
 * run's token (once; it is then kept in the loop's state and announced in its system prompt), and
 * from that move on every call's content is framed as `<tool-data origin status>` with its guides
 * after it, each in a `<system-reminder token>` — composed here, at the one node that appends the
 * move's tool messages, so a guide is read exactly once, whatever pause, resume or restart came
 * between the call and its collection.
 */

/** The run's token of 64 bits, as 16 hex digits, from a fresh id or random bytes. */
export const reminderTokenOf = (seed: string): string =>
  createHash("sha256").update(`agboss/system-reminder/v1:${seed}`).digest("hex").slice(0, 16);

/** A token of random bytes: what a loop with no id source mints. */
export const randomReminderToken = (): string => randomBytes(8).toString("hex");

/** Whether any call of the move carries a guide. */
const hasGuide = (
  results: Readonly<Record<string, StoredToolCall>>,
  calls: readonly ToolCallRequest[],
): boolean => calls.some((call) => (results[call.callId]?.reminders?.length ?? 0) > 0);

/** The token the move's messages use: the run's, else a new one when the move brings a guide, else none. */
export function moveTokenOf(
  current: string,
  results: Readonly<Record<string, StoredToolCall>>,
  calls: readonly ToolCallRequest[],
  mint: () => string,
): string {
  if (current !== "") return current;
  return hasGuide(results, calls) ? mint() : "";
}

/** One call's tool message content: neutralized, and framed with its guides once the run has a token. */
export function toolMessageContentOf(
  token: string,
  call: ToolCallRequest,
  stored: StoredToolCall | undefined,
  content: string,
): string {
  const data = neutralizedToolText(content);
  if (token === "") return data;
  // a call without a stored result was rejected by its approver: never ran, an error
  const status = stored === undefined ? ToolDataStatus.Error : stored.data?.status;
  const origin = stored?.data?.origin ?? `tool:${call.tool}`;
  const reminders = (stored?.reminders ?? []).map((guide) =>
    systemReminderBlock(token, neutralizedToolText(guide)),
  );
  return [toolDataBlock(origin, status, data), ...reminders].join("\n");
}

/** A move's tool messages, one per call in the move's order, and the token they were framed with. */
export interface MoveToolMessages {
  readonly messages: BaseMessage[];
  readonly token: string;
}

/** The tool messages of a move: `contentOf` gives each call's stored result or its rejection. */
export function moveToolMessagesOf(
  state: Pick<AgentLoopStateType, "reminderToken" | "results">,
  calls: readonly ToolCallRequest[],
  deps: Pick<AgentLoopDeps, "reminderTokens">,
  contentOf: (call: ToolCallRequest) => string,
): MoveToolMessages {
  const mint = deps.reminderTokens ?? randomReminderToken;
  const token = moveTokenOf(state.reminderToken, state.results, calls, mint);
  const messages = calls.map((call) => {
    const content = toolMessageContentOf(token, call, state.results[call.callId], contentOf(call));
    return new ToolMessage({ tool_call_id: call.callId, content });
  });
  return { messages, token };
}
