import { ConfigError } from "../../core/error-families/config-errors.js";
import { CachedPart, CacheRetention, type PromptCaching } from "../prompt-caching.js";
import {
  CACHE_POINT,
  type ConverseBody,
  type WireBlock,
  type WireMessage,
} from "./bedrock-types.js";

/**
 * The cache planner: at most four `cachePoint` blocks, by construction, placed in the order the
 * prefix is read: (1) after the last tool, (2) after the last system block, (3) after the last block of the
 * penultimate stable message (the assistant's), (4) after the last block of the newest message (the user's
 * or the tool results'). The tools and the system are one checkpoint each, the history two: four, never
 * five. A checkpoint never follows an empty text, and never `reasoningContent`.
 */

/** Converse caches for five minutes (its default); another retention is refused where the request is made. */
function checked(retention: CacheRetention): void {
  if (retention !== CacheRetention.FiveMinutes)
    throw new ConfigError.PromptCaching({
      message: `Bedrock caches for 5m, not ${retention}`,
    });
}

/** Whether a block can be followed by a checkpoint. */
const canCarry = (block: WireBlock): boolean =>
  !("reasoningContent" in block) && !("cachePoint" in block) && block.text !== "";

/** `blocks` with a checkpoint after the last block that can carry one (none: as they are, `-1` matches no index). */
function markedLast(blocks: readonly WireBlock[]): readonly WireBlock[] {
  const at = blocks.findLastIndex(canCarry);
  return at < 0 ? blocks : [...blocks.slice(0, at + 1), CACHE_POINT, ...blocks.slice(at + 1)];
}

/** The indexes of the messages that take the history's two checkpoints: the assistant's before the newest, and the newest. */
function historyMessages(messages: readonly WireMessage[]): ReadonlySet<number> {
  const newest = messages.length - 1;
  const before = messages.findLastIndex(
    (message, index) => index < newest && message.role === "assistant",
  );
  return new Set([before, newest]);
}

/** The request with its checkpoints placed where `caching` asks; as it is when caching is off. */
export function withCachePoints(body: ConverseBody, caching: PromptCaching): ConverseBody {
  if (caching.kind === "off") return body;
  checked(caching.retention);
  const parts = caching.cachedParts;
  const { toolConfig, system, messages } = body;
  const marked = parts.includes(CachedPart.History) ? historyMessages(messages) : new Set<number>();
  return {
    ...body,
    ...(toolConfig !== undefined && parts.includes(CachedPart.Tools)
      ? { toolConfig: { ...toolConfig, tools: [...toolConfig.tools, CACHE_POINT] } }
      : {}),
    ...(system !== undefined && parts.includes(CachedPart.SystemPrompt)
      ? { system: markedLast(system) }
      : {}),
    messages: messages.map((message, index) =>
      marked.has(index) ? { ...message, content: markedLast(message.content) } : message,
    ),
  };
}
