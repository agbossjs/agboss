import { PauseError } from "../core/error-families/pause-errors.js";
import type { BaseCallbackHandler } from "../langchain-adapter/runnables.js";
import { AIMessage, HumanMessage, SystemMessage } from "../langchain-adapter/messages.js";
import type { ChatDefaults, ModelSettings, ResolvedModelSettings } from "../config/types.js";
import type { Class } from "../components/injection.js";
import type { UsageRecord } from "../finops/usage.js";
import type { ExecutionObserverManager } from "../core/observer-manager.js";
import type { FrameSpec } from "../flow/context/frame.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { ModelGateway } from "../llm/gateway.js";
import { maskForModel, revealFromModel } from "../pii/model-boundary.js";
import type { PiiPolicySet } from "../pii/policy-set.js";
import type { PiiTokenMap } from "../pii/tokens.js";
import {
  ANY_TOOL_REPLY_INTERPRETER_SYSTEM,
  QUESTION_REPLY_INTERPRETER_SYSTEM,
  REPLY_INTERPRETER_SYSTEM,
  replyInputMessage,
} from "../prompts/reply-interpreter.js";
import type { AssembledReplyInterpreter } from "./discovery.js";
import { isApprovalAnswer, replyToolsOf, withCorrectedCall } from "./reply-tools.js";
import type { MissingInputField } from "./missing-input-format.js";
import type { ToolBinding } from "../flow/runtime/answer-tools.js";
import { keepingSpend } from "../finops/report-to-frame.js";
import { answeredUsageOf, chargedCall, reportToFrame } from "../finops/charged-call.js";

/**
 * Reading a free-text reply to a pause (#267 PR 3): what the readers share — their input and result
 * types — and the chat-model reading. `reply-reading.ts` picks the reader (code, decision model or
 * chat model), runs it in the pause's execution frame — its step's `ExecutionContext`, its tenant for
 * the rate limits — and validates what it gives like a decision; `reply-code.ts` and
 * `reply-decision.ts` are the other two. A reply nobody can read — a code interpreter's
 * `ChannelInterpretation.notUnderstood(reason)` (S124 b) or its crash (a throw), a model that gives no
 * answer, an answer that is not valid — is `unreadable`: the caller throws
 * `PauseError.UninterpretableReply` and the pause stays pending. What a model spent is reported either
 * way. A chat-model interpreter makes one chat call under the cost caller
 * `channel-interpreter:<name>` — its instructions after the framework's system text, the question and
 * the reply in the input message, an answer tool of the role's answer DTO and a "not understood" tool
 * (#648); no answer is a decline. Its model reads them through the application's PII policies and its
 * answer is revealed before validation, like an agent's (#120): a token no map knows is a decline, a
 * `block` value in them throws `PiiError.Refused`.
 */

/** What the interpreter reads: the pause's original question and the free-text reply. */
export interface ReplyInterpreterInput {
  readonly ask: unknown;
  readonly reply: string;
}

/** What one reading gave: the answer, or why there is none — and what the call cost. */
export type ModelReading =
  | { readonly kind: "answered"; readonly answer: unknown; readonly usage: readonly UsageRecord[] }
  | { readonly kind: "declined"; readonly reason: string; readonly usage: readonly UsageRecord[] };

/** The policies a reply interpreter's model reads through, and the tokens its execution has. */
export interface ReplyPii {
  readonly policies: PiiPolicySet;
  readonly known: PiiTokenMap;
}

/** Where a model interpreter's call goes: the gateway, its settings, the trace's callbacks, PII. */
export interface ReplyModelSite {
  readonly gateway: ModelGateway;
  readonly settings: ResolvedModelSettings;
  readonly callbacks: readonly BaseCallbackHandler[];
  readonly pii: ReplyPii;
}

/**
 * The system message's head by the role: a question role's (#659), an approval of one tool input's
 * (a capped approval can be a correction, #688), an approval of any tool's (#1656: approve, refuse,
 * or not understood). An approval names no `input` when it gates any tool, so `input` alone does not
 * tell it from a question role: its answer does.
 */
export function systemHeadOf(interpreter: AssembledReplyInterpreter): string {
  if (!isApprovalAnswer(interpreter.answer)) return QUESTION_REPLY_INTERPRETER_SYSTEM;
  return interpreter.input === undefined
    ? ANY_TOOL_REPLY_INTERPRETER_SYSTEM
    : REPLY_INTERPRETER_SYSTEM;
}

/** The model's request through the policies: a blocked value in it is refused. */
async function maskedRequestOf(
  interpreter: AssembledReplyInterpreter,
  input: ReplyInterpreterInput,
  pii: ReplyPii,
): Promise<Awaited<ReturnType<typeof maskForModel>>> {
  const head = systemHeadOf(interpreter);
  const system = `${head}\n\n${interpreter.instructions}`.trim();
  const messages = [
    new SystemMessage(system),
    new HumanMessage(replyInputMessage(input.ask, input.reply)),
  ];
  const masked = await maskForModel(pii.policies, messages, pii.known);
  const refused = await pii.policies.refusalError(masked.blocked, masked.usage);
  if (refused !== undefined) throw refused;
  return masked;
}

/** One call per move (#648, #649): an answer or "not understood", never both, never twice. */
const ONE_CALL: ToolBinding = { parallel_tool_calls: false };

/** The cost caller of a reply interpreter, also its script key in tests. */
export const replyInterpreterCaller = (name: string): string => `channel-interpreter:${name}`;

/** One reading of `input` by a model interpreter. */
export async function readByModel(
  interpreter: AssembledReplyInterpreter,
  input: ReplyInterpreterInput,
  site: ReplyModelSite,
): Promise<ModelReading> {
  const caller = replyInterpreterCaller(interpreter.name);
  const user = { kind: "channel-interpreter", interpreter: interpreter.name, input } as const;
  const chat = site.gateway.chatModel({ user, settings: site.settings });
  if (chat.bindTools === undefined)
    throw new TypeError(`${caller}: ${site.settings.model} cannot call tools`);
  const tools = replyToolsOf(interpreter.answer, interpreter.input);
  const request = await maskedRequestOf(interpreter, input, site.pii);
  const spec = { caller, settings: site.settings, sent: request.messages, sink: reportToFrame };
  const bound = chat.bindTools([...tools.definitions], ONE_CALL);
  const usage = [...request.usage];
  // what the masking and the call spent is the reading's: a reading that fails reports it itself
  const revealed = await keepingSpend(
    () => usage,
    async () => {
      const reply = await chargedCall(
        spec,
        (callbacks) => bound.invoke([...request.messages], { callbacks }),
        [...site.callbacks],
      );
      const isMessage = reply instanceof AIMessage;
      const message = isMessage ? reply : new AIMessage({ content: reply.content });
      usage.push(answeredUsageOf(spec, message));
      return revealFromModel(message, { ...site.pii.known, ...request.tokens });
    },
  );
  if (revealed.unknownTokens.length > 0) {
    const reason = `the model gave unknown tokens ${revealed.unknownTokens.join(", ")}`;
    return { kind: "declined", reason, usage };
  }
  // a question role's answer (#659) is the role's own DTO: nothing laid over a call
  const ask = isApprovalAnswer(interpreter.answer) ? input.ask : undefined;
  const canChange = interpreter.input !== undefined;
  return readingOf(revealed.move.tool_calls ?? [], tools, { ask, canChange }, usage);
}

/** One tool call of the interpreter's move, as LangChain gives it. */
interface MoveCall {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/**
 * What the model's move says (#648): "not understood" with its reason — the first call that says
 * so wins, an answer beside it is no answer —, else the answer, its correction on top of the call's
 * own arguments, else no answer at all.
 */
function readingOf(
  calls: readonly MoveCall[],
  tools: ReturnType<typeof replyToolsOf>,
  call: { readonly ask: unknown; readonly canChange: boolean },
  usage: readonly UsageRecord[],
): ModelReading {
  const { ask, canChange } = call;
  const notUnderstood = calls.find((call) => call.name === tools.notUnderstood);
  if (notUnderstood !== undefined) {
    const { reason } = notUnderstood.args;
    const why = typeof reason === "string" && reason.trim() !== "" ? reason : "no reason given";
    return { kind: "declined", reason: `the reply does not answer the question: ${why}`, usage };
  }
  const answer = calls.find((call) => call.name === tools.answer);
  if (answer === undefined) return { kind: "declined", reason: "the model gave no answer", usage };
  // a question role's answer (#659) is its own DTO, validated as it is: no decision, no call
  if (ask === undefined) return { kind: "answered", answer: answer.args, usage };
  const read = withCorrectedCall(answer.args, ask, canChange);
  if (read.kind === "invalid")
    return { kind: "declined", reason: `the model gave no answer it may: ${read.reason}`, usage };
  return { kind: "answered", answer: read.answer, usage };
}

/** One reply to read: its pause, the text, and what the caller does around the model call. */
export interface ReplyCall {
  readonly pause: PauseRecord;
  readonly reply: string;
  /** The decision as the role validates it (the tool's input checks `overrideInput`). */
  readonly validate: (decision: unknown) => unknown;
  /** Before a model interpreter's call: the tree's budgets checked (an exhausted one throws). */
  readonly beforeModelCall: () => Promise<void>;
  /** The trace's callbacks of the pause's execution (none without tracing). */
  readonly callbacks: readonly BaseCallbackHandler[];
  /** Takes what a model's reading spent and its result does not carry; code that reads a reply has no paid calls. */
  readonly report?: ((record: UsageRecord) => void) | undefined;
  /** The pause's execution and step: what the interpreter's `ExecutionContext` reads. */
  readonly frame: FrameSpec;
  readonly pii: ReplyPii;
  /** The fields an ask for missing inputs waits for (#1571): what the reply must give; absent for any other pause. */
  readonly missing?: readonly MissingInputField[] | undefined;
  /** The paused execution's observers (`onChannelInterpreterStart` / `End`); none for a reading on its own. */
  readonly observer?: ExecutionObserverManager | undefined;
}

/** What reading gave: the validated decision, or why there is none — and what it cost. */
export type ReplyReading =
  | { readonly kind: "read"; readonly decision: unknown; readonly usage: readonly UsageRecord[] }
  | {
      readonly kind: "unreadable";
      readonly error: PauseError.UninterpretableReply;
      readonly usage: readonly UsageRecord[];
    };

/** What the reader runs on: the tree's interpreters, the gateway, the container. */
export interface ReplyReaderParts {
  readonly interpreters: readonly AssembledReplyInterpreter[];
  readonly gateway: ModelGateway;
  readonly chatDefaults: ChatDefaults;
  /** Settings (price) of a chat model, by its provider and model id — like a chat-model router's. */
  readonly chatModelSettings: (model: string, modelProvider?: string) => ModelSettings;
  /** A code interpreter's instance (the container's, or a test's mock). */
  readonly instanceOf: (interpreter: Class) => unknown;
}

/** Reads one reply. */
export type ReplyReader = (call: ReplyCall) => Promise<ReplyReading>;
