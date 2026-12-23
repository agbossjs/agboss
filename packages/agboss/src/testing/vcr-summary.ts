import type { BindToolsInput } from "../langchain-adapter/models.js";
import {
  AIMessage,
  type BaseMessage,
  type ContentBlock,
  type MessageContent,
} from "../langchain-adapter/messages.js";
import { partMetaOf, partOfBlock } from "../models/content.js";

/**
 * What a recorded request shows a person (#1622): beside its opaque hash, an interaction keeps a
 * summary of what was asked — the model, the tools' names, every message's role and text, a router's
 * instructions, a judge's questions, an embeddings batch's texts (cut) — so a replay that misses can
 * say which field changed. A file part is `{ type: "agboss_part", kind, mediaType, sha256 }`, never
 * its bytes. The summary is never matched on: the hash is.
 */

/** A chat request's message as a cassette shows it. */
export interface RecordedMessageSummary {
  readonly role: string;
  readonly content: MessageContent;
  readonly toolCalls?: readonly { readonly name: string; readonly args: unknown }[];
}

/** What a recorded request is shown as, by the kind of call. */
export type RecordedRequestSummary =
  | {
      readonly kind: "chat";
      readonly model: string;
      readonly tools: readonly string[];
      readonly messages: readonly RecordedMessageSummary[];
    }
  | {
      readonly kind: "decision";
      readonly model: string;
      readonly instructions: string;
      readonly input: unknown;
      readonly options: unknown;
    }
  | {
      readonly kind: "decide";
      readonly model: string;
      readonly state: unknown;
      readonly questions: unknown;
    }
  | {
      readonly kind: "embed";
      readonly model: string;
      readonly count: number;
      readonly textsPreview: readonly string[];
      readonly dimensions?: number;
      readonly taskType?: string;
    };

/** The longest text an embeddings batch's preview keeps of each of its texts. */
export const EMBED_PREVIEW_LENGTH = 160;

/** A message's content as it is hashed: a file part as `{ kind, mediaType, sha256 }`, never its bytes (#899 §9). */
export const hashedContentOf = (content: MessageContent): MessageContent =>
  typeof content === "string"
    ? content
    : content.map((block): ContentBlock => {
        const part = partOfBlock(block);
        if (part === undefined) return block;
        const { kind, mediaType, sha256 } = partMetaOf(part);
        return { type: "agboss_part", kind, mediaType, sha256 };
      });

/** A bound tool's name: a LangChain tool's, or the `function.name` of an OpenAI-shaped one. */
function toolNameOf(tool: BindToolsInput): string {
  const named: unknown = tool;
  if (typeof named === "object" && named !== null) {
    if ("name" in named && typeof named.name === "string") return named.name;
    if ("function" in named && typeof named.function === "object" && named.function !== null) {
      if ("name" in named.function && typeof named.function.name === "string")
        return named.function.name;
    }
  }
  return "(unnamed tool)";
}

/** A chat request's summary: the model, the bound tools' names and every message. */
export function chatSummaryOf(
  model: string,
  messages: readonly BaseMessage[],
  tools: readonly BindToolsInput[],
): RecordedRequestSummary {
  return {
    kind: "chat",
    model,
    tools: tools.map(toolNameOf),
    messages: messages.map((message): RecordedMessageSummary => {
      const calls = AIMessage.isInstance(message) ? (message.tool_calls ?? []) : [];
      return {
        role: message.type,
        content: hashedContentOf(message.content),
        ...(calls.length === 0
          ? {}
          : { toolCalls: calls.map((call) => ({ name: call.name, args: call.args })) }),
      };
    }),
  };
}

/** A router's or guard's decision request. */
export const decisionSummaryOf = (
  model: string,
  instructions: string,
  input: unknown,
  options: unknown,
): RecordedRequestSummary => ({ kind: "decision", model, instructions, input, options });

/** A judge's `decide` request. */
export const decideSummaryOf = (
  model: string,
  state: unknown,
  questions: unknown,
): RecordedRequestSummary => ({ kind: "decide", model, state, questions });

/** An embeddings batch's request: its texts cut to a preview. */
export function embedSummaryOf(
  model: string,
  texts: readonly string[],
  dimensions: number | undefined,
  taskType: string | undefined,
): RecordedRequestSummary {
  return {
    kind: "embed",
    model,
    count: texts.length,
    textsPreview: texts.map((text) => text.slice(0, EMBED_PREVIEW_LENGTH)),
    ...(dimensions === undefined ? {} : { dimensions }),
    ...(taskType === undefined ? {} : { taskType }),
  };
}
