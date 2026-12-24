import { neutralizedToolText } from "../../tools/index.js";
import { systemReminderBlock, toolDataBlock } from "../../prompts/agents.js";
import { ToolMessage, type BaseMessage } from "../../langchain-adapter/messages.js";
import {
  keptReminderTokenOf,
  randomReminderToken,
  type AgentLoopDeps,
  type ToolCallRequest,
} from "./deps.js";
import type { AgentLoopStateType, StoredToolCall } from "./state.js";
import { withoutRefusedArguments } from "./refused-arguments.js";
import { ToolDataStatus } from "./tool-data.js";
import { lazyLoad } from "../../infrastructure/clock.js";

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

/** A move as the model reads it back, its tool messages after it — one per call in the move's order —, and the token they were framed with. */
export interface MoveToolMessages {
  readonly messages: BaseMessage[];
  readonly token: string;
}

/** A move and its tool messages: a call the PII policies refused without its arguments, `contentOf` gives each call's stored result or its rejection. */
export function moveToolMessagesOf(
  state: Pick<AgentLoopStateType, "move" | "prepared" | "reminderToken" | "results">,
  calls: readonly ToolCallRequest[],
  deps: Pick<AgentLoopDeps, "reminderTokens">,
  contentOf: (call: ToolCallRequest) => string,
): MoveToolMessages {
  const mint = deps.reminderTokens ?? randomReminderToken;
  const token = moveTokenOf(keptReminderTokenOf(state), state.results, calls, mint);
  const answers = calls.map((call) => {
    const content = toolMessageContentOf(token, call, state.results[call.callId], contentOf(call));
    return new ToolMessage({ tool_call_id: call.callId, content });
  });
  return { messages: [...withoutRefusedArguments(state), ...answers], token };
}

/**
 * The move under the agent's `loopPolicy` (#1525): its results with the `consecutiveErrors`
 * reminders and its entries for the visit's `spinLog`; none for an agent that declares none — the
 * policy's module is never loaded and the loop's state never written.
 */
export async function collectedSpinsOf(
  state: AgentLoopStateType,
  deps: Pick<AgentLoopDeps, "agent">,
): Promise<ReturnType<typeof import("./loop-policy.js").collectedSpins> | undefined> {
  const policy = deps.agent.loopPolicy;
  if (policy === undefined) return undefined;
  const { collectedSpins } = await lazyLoad(import("./loop-policy.js"));
  return collectedSpins(policy, { state, agent: deps.agent.name, spent: [] });
}
