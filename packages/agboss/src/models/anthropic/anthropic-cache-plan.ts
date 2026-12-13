import { ConfigError } from "../../core/error-families/config-errors.js";
import { CachedPart, CacheRetention, type PromptCaching } from "../prompt-caching.js";
import type { CacheControl } from "../wire.js";
import type { MessagesBody, WireBlock, WireTurn } from "./anthropic-types.js";

/**
 * The cache planner: at most four `cache_control` breakpoints — the API's ceiling — placed in the
 * order the prefix is read: (1) the last tool, (2) the last system block, (3) the last block of the
 * penultimate stable turn (the assistant's), (4) the last block of the newest turn (the user's or the
 * tool results'). The tools and the system are one breakpoint each, the history two: four, never five.
 */

/** The most breakpoints one request carries. */
export const MAX_BREAKPOINTS = 4;

/** The marker for a retention: five minutes is the API's default, an hour says so; a day it has not. */
export function cacheControlOf(retention: CacheRetention): CacheControl {
  if (retention === CacheRetention.FiveMinutes) return { type: "ephemeral" };
  if (retention === CacheRetention.OneHour) return { type: "ephemeral", ttl: "1h" };
  throw new ConfigError.PromptCaching({
    message: `the Anthropic API caches for 5m or 1h, not ${retention}`,
  });
}

/** Whether a block can carry a marker: thinking blocks cannot, and neither can an empty text. */
const canCarry = (block: WireBlock): boolean =>
  block.type !== "thinking" && block.type !== "redacted_thinking" && block.text !== "";

/** `blocks` with the marker on the last block that can carry it (none: as they are, `-1` matches no index). */
function markedLast(blocks: readonly WireBlock[], control: CacheControl): readonly WireBlock[] {
  const at = blocks.findLastIndex(canCarry);
  return blocks.map((block, index) =>
    index === at ? { ...block, cache_control: control } : block,
  );
}

/** The indexes of the turns that take the history's two breakpoints: the assistant's before the newest, and the newest (`-1` matches no turn). */
function historyTurns(turns: readonly WireTurn[]): readonly number[] {
  const newest = turns.length - 1;
  const before = turns.findLastIndex((turn, index) => index < newest && turn.role === "assistant");
  return [before, newest];
}

/** The request with its breakpoints placed where `caching` asks; as it is when caching is off. */
export function withBreakpoints(body: MessagesBody, caching: PromptCaching): MessagesBody {
  if (caching.kind === "off") return body;
  const control = cacheControlOf(caching.retention);
  const parts = caching.cachedParts;
  const { tools, system, messages } = body;
  const marked = parts.includes(CachedPart.History)
    ? new Set(historyTurns(messages))
    : new Set<number>();
  return {
    ...body,
    ...(tools !== undefined && parts.includes(CachedPart.Tools)
      ? {
          tools: tools.map((tool, index) =>
            index === tools.length - 1 ? { ...tool, cache_control: control } : tool,
          ),
        }
      : {}),
    ...(system !== undefined && parts.includes(CachedPart.SystemPrompt)
      ? { system: markedLast(system, control) }
      : {}),
    messages: messages.map((turn, index) =>
      marked.has(index) ? { ...turn, content: markedLast(turn.content, control) } : turn,
    ),
  };
}
