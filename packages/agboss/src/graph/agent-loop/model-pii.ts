import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "../../langchain-adapter/messages.js";
import { keepingSpend } from "../../finops/report-to-frame.js";
import type { UsageRecord } from "../../finops/usage.js";
import { maskForModel, revealFromModel, type MaskedRequest } from "../../pii/model-boundary.js";
import type { PiiFinding } from "../../pii/masking.js";
import { KeySurrogates } from "../../pii/key-surrogates.js";
import { contentWithKeys } from "../../pii/message-mask.js";
import { DetectionMode } from "../../pii/runtime-policy.js";
import { asRecord, mappedStringsAsync } from "../../pii/strings.js";
import type { PiiPolicySet } from "../../pii/policy-set.js";
import { unknownTokenMessage } from "../../prompts/pii.js";
import { reminderAnnouncement } from "../../prompts/agents.js";
import { normalisePromptText } from "../../components/prompt-render.js";
import { invalidAnswer } from "./answer-node.js";
import { declaredNamesOf } from "./declared-names.js";
import { callsOf, isAnswerCall, keptReminderTokenOf, type AgentLoopDeps } from "./deps.js";
import { loopUsage, type AgentLoopStateType, type AgentLoopUpdate } from "./state.js";

/**
 * The agent's side of the model boundary (#120 S38): its request masked by its policies (a block
 * rule in what came in refuses the execution), its move revealed before anything validates it — a
 * token no map knows is an invalid answer (S9) — and its final answer checked against the block
 * rules (`PiiError.Refused`).
 */

/**
 * The policies at the agent's model with the execution's sensitive values and key (#334); none = no
 * masking.
 */
export const loopPoliciesOf = (
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
): PiiPolicySet | undefined => deps.pii?.withValues(state.piiValues).withFieldKey(state.piiKey);

/** The agent's instructions, and the run's reminder token announced once it has one (#1527). */
const systemPromptOf = (state: AgentLoopStateType, deps: AgentLoopDeps): string => {
  const instructions = normalisePromptText(deps.agent.instructions);
  const token = keptReminderTokenOf(state);
  return token === "" ? instructions : `${instructions}\n\n${reminderAnnouncement(token)}`;
};

/** The request as the model reads it: instructions, then the conversation, masked. */
export async function maskedRequest(
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
): Promise<MaskedRequest> {
  const messages = [new SystemMessage(systemPromptOf(state, deps)), ...state.messages];
  const set = loopPoliciesOf(state, deps);
  if (set === undefined) return { messages, tokens: {}, cache: {}, blocked: [], usage: [] };
  const names = declaredNamesOf(deps.agent);
  const request = await maskForModel(set, messages, state.piiTokens, state.piiMasked, names);
  const usage = [...loopUsage(state), ...request.usage];
  const refused = await set.refusalError(request.blocked, usage, request.usage);
  if (refused !== undefined) throw refused;
  return request;
}

/** The move as the loop goes on with it, or the invalid answer it is. */
export type OutgoingMove =
  | { readonly kind: "move"; readonly move: AIMessage; readonly usage: readonly UsageRecord[] }
  | { readonly kind: "invalid"; readonly update: AgentLoopUpdate };

/** Whether the move ends the agent's turn: a text reply, or an answer tool. */
const isFinal = (move: AIMessage, deps: AgentLoopDeps): boolean => {
  const calls = callsOf(move);
  return calls.length === 0 || calls.some((call) => isAnswerCall(deps.agent, call));
};

/** The final answer with a surrogate for each free key that holds a value; a call beside it that is no answer keeps its keys (the tool task refuses them). */
async function answerWithKeys(
  move: AIMessage,
  keys: KeySurrogates,
  deps: AgentLoopDeps,
): Promise<AIMessage> {
  const calls = [];
  for (const call of move.tool_calls ?? []) {
    const args = asRecord(await keys.shown(call.args));
    calls.push(isAnswerCall(deps.agent, { tool: call.name }) ? { ...call, args } : call);
  }
  return new AIMessage({
    content: await contentWithKeys(move.content, (value) => keys.shown(value)),
    tool_calls: calls,
    invalid_tool_calls: move.invalid_tool_calls ?? [],
  });
}

/** A final answer that passed its check: its keys as the caller gets them, and what the check cost. */
interface CheckedAnswer {
  readonly move: AIMessage;
  readonly usage: readonly UsageRecord[];
}

/** A block rule in the model's final answer refuses the execution (in a tool call: the tool task). */
async function checkedAnswer(
  move: AIMessage,
  request: MaskedRequest,
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
  { set, spent }: { readonly set: PiiPolicySet; readonly spent: readonly UsageRecord[] },
): Promise<CheckedAnswer> {
  const usage: UsageRecord[] = [];
  const blocked: PiiFinding[] = [];
  const check = async (text: string): Promise<string> => {
    const { masked, usage: cost } = await set.mask(text, state.piiTokens, DetectionMode.WithModel);
    usage.push(...cost);
    blocked.push(...masked.blocked);
    return text;
  };
  const texts = [move.content, ...(move.tool_calls ?? []).map((call) => call.args)];
  // the names the answer's DTO declares are never replaced: the answer still fits it
  const keys = new KeySurrogates(
    set,
    { tokens: {}, blocked, usage, cached: {} },
    {
      known: { ...state.piiTokens, ...request.tokens },
      cache: { ...state.piiMasked, ...request.cache },
      declared: declaredNamesOf(deps.agent),
    },
  );
  // the call that gave the answer is not in the loop's state yet: it is kept with its check
  const answer = await keepingSpend(
    () => [...spent, ...usage],
    async () => {
      await mappedStringsAsync(texts, check);
      return answerWithKeys(move, keys, deps);
    },
  );
  const paid = [...spent, ...usage];
  const refused = await set.refusalError(blocked, [...loopUsage(state), ...paid], paid);
  if (refused !== undefined) throw refused;
  return { move: answer, usage };
}

/** What the model reads back for a move that used tokens nobody gave it. */
function unknownTokenMessages(move: AIMessage, tokens: readonly string[]): BaseMessage[] {
  const content = unknownTokenMessage(tokens);
  const calls = callsOf(move);
  if (calls.length === 0) return [move, new HumanMessage({ content })];
  return [move, ...calls.map((call) => new ToolMessage({ tool_call_id: call.callId, content }))];
}

/** The model's move revealed (its tokens back to their values), checked, or an invalid answer. */
export async function outgoingMove(
  move: AIMessage,
  request: MaskedRequest,
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
  spent: readonly UsageRecord[],
): Promise<OutgoingMove> {
  const set = loopPoliciesOf(state, deps);
  if (set === undefined) return { kind: "move", move, usage: [] };
  const { move: checked, usage } = isFinal(move, deps)
    ? await checkedAnswer(move, request, state, deps, { set, spent })
    : { move, usage: [] };
  const revealed = revealFromModel(checked, { ...state.piiTokens, ...request.tokens });
  if (revealed.unknownTokens.length === 0) return { kind: "move", move: revealed.move, usage };
  const problem = unknownTokenMessage(revealed.unknownTokens);
  const messages = unknownTokenMessages(revealed.move, revealed.unknownTokens);
  const paid = [...spent, ...usage];
  const update = await invalidAnswer(state, deps, problem, messages, paid);
  return { kind: "invalid", update: { ...update, usage: paid } };
}
