import { ConfigError } from "../../core/error-families/config-errors.js";
import { ReasoningEffort, type Reasoning } from "../reasoning.js";
import type { WireMessage } from "./bedrock-types.js";

/**
 * Reasoning on the wire (#1618), as each family asks for it in `additionalModelRequestFields`. Claude: a
 * budget is `thinking: { type: "enabled", budget_tokens }` and is paid on top of `maxTokens` (the ceiling
 * is `maxTokens + budget`, which also keeps `max_tokens > budget_tokens`), with no `temperature`. Nova: an
 * effort is `reasoningConfig: { type: "enabled", maxReasoningEffort }`, again with no `temperature`.
 * DeepSeek-R1 reasons always and is asked nothing.
 */

/** The smallest budget Claude takes. */
export const MIN_BUDGET_TOKENS = 1024;

/** What reasoning adds to a request. */
export interface ThinkingFields {
  readonly maxTokens: number;
  readonly additionalModelRequestFields?: Readonly<Record<string, unknown>>;
  /** Whether the request may carry a `temperature`. */
  readonly sampled: boolean;
}

const refused = (message: string): ConfigError.Reasoning => new ConfigError.Reasoning({ message });

const NOVA_EFFORTS: ReadonlyMap<ReasoningEffort, string> = new Map([
  [ReasoningEffort.Low, "low"],
  [ReasoningEffort.Medium, "medium"],
  [ReasoningEffort.High, "high"],
]);

/** Whether the turn the model is in the middle of (tool results after its tool calls) has no reasoning block to continue. */
export function lacksThinkingToContinue(messages: readonly WireMessage[]): boolean {
  const last = messages.at(-1);
  if (last?.role !== "user" || !last.content.some((block) => "toolResult" in block)) return false;
  const assistant = messages.at(-2);
  if (assistant?.role !== "assistant") return false;
  return assistant.content[0] === undefined || !("reasoningContent" in assistant.content[0]);
}

function claudeFields(
  reasoning: Extract<Reasoning, { kind: "on" }>,
  maxTokens: number,
): ThinkingFields {
  const { budget, effort } = reasoning;
  if (budget === undefined || effort !== undefined)
    throw refused("a Claude model on Bedrock takes a thinking budget (and no effort)");
  if (budget.tokens < MIN_BUDGET_TOKENS)
    throw refused(
      `Claude takes a thinking budget of ${String(MIN_BUDGET_TOKENS)} tokens or more, got ${String(budget.tokens)}`,
    );
  return {
    maxTokens: maxTokens + budget.tokens,
    additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: budget.tokens } },
    sampled: false,
  };
}

function novaFields(
  reasoning: Extract<Reasoning, { kind: "on" }>,
  maxTokens: number,
): ThinkingFields {
  // Stryker disable next-line ConditionalExpression: equivalent: the map has no key undefined, so both ways give none
  const effort = reasoning.effort === undefined ? undefined : NOVA_EFFORTS.get(reasoning.effort);
  if (reasoning.budget !== undefined || effort === undefined)
    throw refused("a Nova model takes a reasoning effort of low, medium or high (and no budget)");
  return {
    maxTokens,
    additionalModelRequestFields: {
      reasoningConfig: { type: "enabled", maxReasoningEffort: effort },
    },
    sampled: false,
  };
}

/**
 * The request's reasoning fields for `model`. `continuing: false` is a tool turn another provider began (a
 * fallback took over mid-turn: it left no signed reasoning block): Claude refuses to continue it with
 * thinking on, so the request goes without — the answer is bounded by `maxTokens` all the same.
 */
export function thinkingFieldsOf(
  model: string,
  reasoning: Reasoning,
  maxTokens: number,
  continuing: boolean,
): ThinkingFields {
  const off: ThinkingFields = { maxTokens, sampled: true };
  if (reasoning.kind === "off" || model.includes("deepseek.r1")) return off;
  if (model.includes("anthropic.claude"))
    return continuing ? claudeFields(reasoning, maxTokens) : off;
  if (model.includes("amazon.nova")) return novaFields(reasoning, maxTokens);
  throw refused(`${model} on Bedrock takes no reasoning setting`);
}
