import type { AIMessage, BaseMessage } from "../../langchain-adapter/messages.js";
import { messageLike } from "../../pii/message-mask.js";
import type { AgentLoopStateType } from "./state.js";

/**
 * The move as the conversation keeps it (#1774): a call the PII policies refused stays without its arguments. The model is sent the
 * conversation with every later request, where a key is never masked: the arguments of a call refused for a key would refuse the
 * next request too, and with it the execution — while the model is to read the refusal and write the call again. The call's record
 * in the trajectory keeps what the model asked for.
 */
export function withoutRefusedArguments(
  state: Pick<AgentLoopStateType, "move" | "prepared">,
): readonly BaseMessage[] {
  const { move, prepared } = state;
  if (move === null) return [];
  const isRefused = (id: string | undefined): boolean => prepared[id ?? ""]?.kind === "refused";
  const calls = move.tool_calls ?? [];
  if (!calls.some(({ id }) => isRefused(id))) return [move];
  const shown = calls.map((call) => (isRefused(call.id) ? { ...call, args: {} } : call));
  return [messageLike(move, contentWithout(move.content, isRefused), shown)];
}

/** The content without the blocks a provider repeats the refused calls in: a block with a call's id. */
const contentWithout = (
  content: AIMessage["content"],
  isRefused: (id: string | undefined) => boolean,
): AIMessage["content"] =>
  typeof content === "string"
    ? content
    : content.filter(({ id }) => typeof id !== "string" || !isRefused(id));
