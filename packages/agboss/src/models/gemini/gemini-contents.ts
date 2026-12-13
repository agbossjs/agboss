import {
  AIMessage,
  ToolMessage,
  type BaseMessage,
  type MessageContent,
  type ToolCall,
} from "../../langchain-adapter/messages.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { partOfBlock } from "../content.js";
import { inlineDataOf, type GeminiInlineData } from "./gemini-parts.js";
import { signatureFor } from "./gemini-signature.js";

/** A part of a Gemini content. */
export type GeminiPart =
  | { readonly text: string }
  | GeminiInlineData
  | {
      readonly functionCall: {
        readonly name: string;
        readonly args: Readonly<Record<string, unknown>>;
      };
      readonly thoughtSignature?: string;
    }
  | {
      readonly functionResponse: {
        readonly name: string;
        readonly response: Readonly<Record<string, unknown>>;
      };
    };

/** One turn of the conversation: the user's (and the tools' results) or the model's. */
export interface GeminiContent {
  readonly role: "user" | "model";
  readonly parts: readonly GeminiPart[];
}

/** The conversation as the request has it: the instructions apart, the turns in order. */
export interface GeminiConversation {
  readonly systemInstruction?: { readonly parts: readonly { readonly text: string }[] };
  readonly contents: readonly GeminiContent[];
}

/** Blocks of an assistant message the tool calls already say (another dialect's): they carry no text of their own. */
const SAID_BY_TOOL_CALLS: ReadonlySet<string> = new Set([
  "tool_use",
  "thinking",
  "redacted_thinking",
  "reasoning",
  "tool_call",
  "function_call",
]);

/** The parts of a message's content: its texts and its files, in order. */
function partsOfContent(content: MessageContent, who: string): readonly GeminiPart[] {
  if (typeof content === "string") return content === "" ? [] : [{ text: content }];
  return content.flatMap((block): readonly GeminiPart[] => {
    const file = partOfBlock(block);
    if (file !== undefined) return [inlineDataOf(file)];
    if (block.type === "text" && typeof block.text === "string")
      return block.text === "" ? [] : [{ text: block.text }];
    if (SAID_BY_TOOL_CALLS.has(block.type)) return [];
    throw new ConfigError.ModelProvider({
      message: `${who}: a Gemini request carries text and file parts only, not a "${block.type}" part`,
    });
  });
}

const textsOf = (parts: readonly GeminiPart[]): string =>
  parts.map((part) => ("text" in part ? part.text : "")).join("");

/** The tool calls of a model message: none when the message has none. */
const callsOf = (message: AIMessage): readonly ToolCall[] => message.tool_calls ?? [];

/** A model turn's parts: its text, then each tool call with the signature its model made. */
function modelPartsOf(message: AIMessage, model: string): readonly GeminiPart[] {
  const calls = callsOf(message).map((call): GeminiPart => {
    const thoughtSignature = signatureFor(call, model);
    return {
      functionCall: { name: call.name, args: call.args },
      ...(thoughtSignature === undefined ? {} : { thoughtSignature }),
    };
  });
  return [...partsOfContent(message.content, "assistant"), ...calls];
}

/** What a tool answered, as the object Gemini reads: `output`, or `error` for a failed call. */
function responseOf(message: ToolMessage): Readonly<Record<string, unknown>> {
  const text = textsOf(partsOfContent(message.content, "tool"));
  return message.status === "error" ? { error: text } : { output: text };
}

/** The conversation as Gemini's `contents`: a tool's results in one user turn, in the order of the calls. */
export function conversationOf(
  messages: readonly BaseMessage[],
  model: string,
): GeminiConversation {
  const system: { text: string }[] = [];
  const contents: GeminiContent[] = [];
  const names = new Map<string, string>();
  const add = (role: GeminiContent["role"], parts: readonly GeminiPart[]): void => {
    if (parts.length === 0) return;
    const last = contents.at(-1);
    // the results of one move's tool calls are one turn; so are consecutive user messages
    if (last?.role === "user" && role === "user")
      contents[contents.length - 1] = { role, parts: [...last.parts, ...parts] };
    else contents.push({ role, parts });
  };
  for (const message of messages) {
    if (AIMessage.isInstance(message)) {
      callsOf(message).forEach((call) => names.set(call.id ?? "", call.name));
      add("model", modelPartsOf(message, model));
    } else if (ToolMessage.isInstance(message)) {
      const name = message.name ?? names.get(message.tool_call_id);
      if (name === undefined)
        throw new ConfigError.ModelProvider({
          message: "a tool result answers a call the conversation does not hold",
        });
      add("user", [{ functionResponse: { name, response: responseOf(message) } }]);
    } else if (message.type === "system") {
      system.push(...partsOfContent(message.content, "system").filter((part) => "text" in part));
    } else add("user", partsOfContent(message.content, "user"));
  }
  return { ...(system.length === 0 ? {} : { systemInstruction: { parts: system } }), contents };
}
