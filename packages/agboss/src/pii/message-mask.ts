import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
  type ContentBlock,
  type MessageContent,
} from "../langchain-adapter/messages.js";
import { isSealedThinking, partOfBlock } from "../models/content.js";
import { asRecord, mappedStringsAsync } from "./strings.js";

/**
 * One message with every text through a mask (#120): its content and, for a model's move, each
 * call's arguments. `isIncoming` tells what came into the execution (instructions, memory, input,
 * tool results) from what a model said — a block rule refuses only the first.
 */
export type MessageTextMask = (text: string, isIncoming: boolean) => Promise<string>;

/** The blocks that carry a file's bytes: the framework's part and the four a provider's wire has. */
const FILE_BLOCK_TYPES = new Set(["image_url", "file", "input_audio", "video_url"]);

export const isFileBlock = (block: ContentBlock): boolean =>
  partOfBlock(block) !== undefined || FILE_BLOCK_TYPES.has(block.type);

/** An object of a message (a call's arguments, a block that is no text, no file and no sealed thinking) with its keys as they are to be shown. */
export type ObjectKeyMask = (value: unknown) => Promise<unknown>;

const isObjectBlock = (block: ContentBlock): boolean =>
  !isFileBlock(block) && block.type !== "text" && !isSealedThinking(block);

/** The content with the keys of its object blocks through `keys`. */
export async function contentWithKeys(
  content: MessageContent,
  keys: ObjectKeyMask,
): Promise<MessageContent> {
  if (typeof content === "string") return content;
  const blocks: typeof content = [];
  for (const block of content)
    blocks.push(isObjectBlock(block) ? ((await keys(block)) as ContentBlock) : block);
  return blocks;
}

/** The message rebuilt of its kind with the keys of its objects through `keys`. */
export async function messageWithKeys(
  message: BaseMessage,
  keys: ObjectKeyMask,
): Promise<BaseMessage> {
  const toolCalls = [];
  if (message instanceof AIMessage)
    for (const call of message.tool_calls ?? [])
      toolCalls.push({ ...call, args: asRecord(await keys(call.args)) });
  return messageLike(message, await contentWithKeys(message.content, keys), toolCalls);
}

/** What a file block shows in place of a file's bytes. */
const BYTES = "[file bytes]";
/** The fields of a provider's file block that hold bytes in base64. */
const BYTES_FIELDS: ReadonlySet<string> = new Set(["data", "file_data"]);

/** A file block as an observer may see it: its bytes, in a `data:` URL or in base64, left out; its address and name stay to be masked. */
export const withoutFileBytes = (block: ContentBlock): ContentBlock => ({
  ...withoutBytes(block),
  type: block.type,
});

const withoutBytes = (value: object): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(value).map(([key, item]: [string, unknown]) => {
      if (typeof item === "string")
        return [key, BYTES_FIELDS.has(key) || /^\s*data:/i.test(item) ? BYTES : item];
      return [key, typeof item === "object" && item !== null ? withoutBytes(item) : item];
    }),
  );

async function maskedContent(
  content: MessageContent,
  mask: MessageTextMask,
  isIncoming: boolean,
  keepsSealed: boolean,
): Promise<MessageContent> {
  if (typeof content === "string") return mask(content, isIncoming);
  // a file block is passed through untouched — PII never sees bytes (#899 §5); a text block's text
  // and every other kind of block's strings are masked
  const blocks: typeof content = [];
  for (const block of content) {
    if (isFileBlock(block) || (keepsSealed && isSealedThinking(block))) blocks.push(block);
    else if (block.type === "text" && typeof block.text === "string")
      blocks.push({ ...block, text: await mask(block.text, isIncoming) });
    else
      blocks.push(
        (await mappedStringsAsync(block, (text) =>
          mask(text, isIncoming),
        )) as (typeof content)[number],
      );
  }
  return blocks;
}

/** The message rebuilt of its kind with each content block through `shown` (a file part without its bytes, #899). */
export function messageWithBlocks(
  message: BaseMessage,
  shown: (block: ContentBlock) => ContentBlock,
): BaseMessage {
  const { content } = message;
  if (typeof content === "string") return message;
  const calls = message instanceof AIMessage ? message.tool_calls : [];
  return messageLike(message, content.map(shown), calls);
}

/** A message of `message`'s kind with the content and, for a model's move, the calls given. */
export function messageLike(
  message: BaseMessage,
  content: MessageContent,
  toolCalls: AIMessage["tool_calls"] = [],
): BaseMessage {
  if (message instanceof AIMessage) return new AIMessage({ content, tool_calls: toolCalls });
  if (message instanceof ToolMessage)
    return new ToolMessage({ tool_call_id: message.tool_call_id, content });
  if (message instanceof SystemMessage) return new SystemMessage({ content });
  return new HumanMessage({ content });
}

/**
 * The message rebuilt of its kind, its texts masked. `keepsSealed`: it goes back to the model that wrote it, so its
 * signed or encrypted thinking stays as it came (a provider refuses a changed one); that model said it already.
 */
export async function maskedMessageOf(
  message: BaseMessage,
  mask: MessageTextMask | ((text: string) => Promise<string>),
  keepsSealed = false,
): Promise<BaseMessage> {
  if (message instanceof AIMessage) {
    const toolCalls = [];
    for (const call of message.tool_calls ?? []) {
      const args = await mappedStringsAsync(call.args, (text) => mask(text, false));
      toolCalls.push({ ...call, args: asRecord(args) });
    }
    const content = await maskedContent(message.content, mask, false, keepsSealed);
    return messageLike(message, content, toolCalls);
  }
  return messageLike(message, await maskedContent(message.content, mask, true, false));
}
