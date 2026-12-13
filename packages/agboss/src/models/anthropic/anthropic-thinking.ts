import { ConfigError } from "../../core/error-families/config-errors.js";
import { ReasoningEffort, type Reasoning } from "../reasoning.js";
import type { WireTurn } from "./anthropic-types.js";

/**
 * Reasoning on the wire (#1462). A budget is `thinking: { type: "enabled", budget_tokens }` and is paid
 * on top of `maxTokens`: `max_tokens = maxTokens + budget.tokens`, which also keeps the API's
 * `max_tokens > budget_tokens`. An effort alone is `thinking: { type: "adaptive" }` with
 * `output_config.effort`, and `maxTokens` already bounds the answer and the thinking together.
 */

/** The smallest budget the API takes. */
export const MIN_BUDGET_TOKENS = 1024;

/** What reasoning adds to a request. */
export interface ThinkingFields {
  readonly max_tokens: number;
  readonly thinking?: Readonly<Record<string, unknown>>;
  readonly output_config?: Readonly<Record<string, unknown>>;
  /** Whether the request may carry a `temperature`: the API takes none beside thinking. */
  readonly sampled: boolean;
}

/** The API's effort for ours: it has no `minimal`, and its `max` is our `xhigh`. */
const EFFORTS: Readonly<Record<ReasoningEffort, string>> = {
  [ReasoningEffort.Minimal]: "low",
  [ReasoningEffort.Low]: "low",
  [ReasoningEffort.Medium]: "medium",
  [ReasoningEffort.High]: "high",
  [ReasoningEffort.ExtraHigh]: "max",
};

const refused = (message: string): ConfigError.Reasoning => new ConfigError.Reasoning({ message });

/** Whether the turn the model is in the middle of (tool results after its tool calls) has no thinking block to continue. */
export function lacksThinkingToContinue(turns: readonly WireTurn[]): boolean {
  const last = turns.at(-1);
  if (last?.role !== "user" || !last.content.some((block) => block.type === "tool_result"))
    return false;
  const assistant = turns.at(-2);
  if (assistant?.role !== "assistant") return false;
  // Stryker disable next-line OptionalChaining: equivalent: a turn that is kept has content (`joined` drops the empty ones)
  const first = assistant.content[0]?.type;
  return first !== "thinking" && first !== "redacted_thinking";
}

/**
 * The request's reasoning fields. `continuing: false` is a tool turn another provider began (a fallback
 * took over mid-turn: it left no signed thinking block): the API refuses to continue it with thinking
 * on, so the request goes without thinking — the answer is bounded by `maxTokens` all the same.
 */
export function thinkingFieldsOf(
  reasoning: Reasoning,
  maxTokens: number,
  continuing: boolean,
): ThinkingFields {
  if (reasoning.kind === "off" || !continuing) return { max_tokens: maxTokens, sampled: true };
  const { budget, effort } = reasoning;
  if (budget === undefined) {
    // the type allows no other: an effort alone
    return {
      max_tokens: maxTokens,
      thinking: { type: "adaptive" },
      output_config: { effort: EFFORTS[effort] },
      sampled: false,
    };
  }
  if (effort !== undefined)
    throw refused("the Anthropic API takes a thinking budget or an effort, not both");
  if (budget.tokens < MIN_BUDGET_TOKENS)
    throw refused(
      `the Anthropic API takes a thinking budget of ${String(MIN_BUDGET_TOKENS)} tokens or more, got ${String(budget.tokens)}`,
    );
  return {
    max_tokens: maxTokens + budget.tokens,
    thinking: { type: "enabled", budget_tokens: budget.tokens },
    sampled: false,
  };
}
