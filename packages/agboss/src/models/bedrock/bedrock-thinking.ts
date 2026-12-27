import type { Reasoning } from "../reasoning.js";
import type { WireMessage } from "./bedrock-types.js";

/**
 * Reasoning on the wire (#1618), in the form the use chose and never by a model's name (review 0.1.4 M-4). A budget
 * is `additionalModelRequestFields.thinking: { type: "enabled", budget_tokens }`, paid on top of `maxTokens` (the
 * ceiling is `maxTokens + budget`). An effort is Converse's own `outputConfig.effort`, its word as it is; `maxTokens`
 * bounds the answer and the thinking together. With either, no `temperature`. What a model does not take is
 * Bedrock's to refuse: a `BedrockError` of status 400.
 */

/** What reasoning adds to a request. */
export interface ThinkingFields {
  readonly maxTokens: number;
  readonly additionalModelRequestFields?: Readonly<Record<string, unknown>>;
  readonly outputConfig?: Readonly<Record<string, unknown>>;
  /** Whether the request may carry a `temperature`. */
  readonly sampled: boolean;
}

/** Whether the turn the model is in the middle of (tool results after its tool calls) has no reasoning block to continue. */
export function lacksThinkingToContinue(messages: readonly WireMessage[]): boolean {
  const last = messages.at(-1);
  if (last?.role !== "user" || !last.content.some((block) => "toolResult" in block)) return false;
  const assistant = messages.at(-2);
  if (assistant?.role !== "assistant") return false;
  return assistant.content[0] === undefined || !("reasoningContent" in assistant.content[0]);
}

/**
 * The request's reasoning fields. `continuing: false` is a tool turn that left no reasoning block (another provider
 * began it: a fallback took over mid-turn): a thinking budget cannot continue it, so the request goes without one —
 * the answer is bounded by `maxTokens` all the same. An effort asks for no such block and is sent.
 */
export function thinkingFieldsOf(
  reasoning: Reasoning,
  maxTokens: number,
  continuing: boolean,
): ThinkingFields {
  const { budget, effort } =
    // Stryker disable next-line ObjectLiteral: equivalent — destructuring budget and effort from {} yields undefined for both
    reasoning.kind === "on" ? reasoning : { budget: undefined, effort: undefined };
  const thinking = continuing ? budget : undefined;
  return {
    maxTokens: maxTokens + (thinking?.tokens ?? 0),
    ...(thinking === undefined
      ? {}
      : {
          additionalModelRequestFields: {
            thinking: { type: "enabled", budget_tokens: thinking.tokens },
          },
        }),
    ...(effort === undefined ? {} : { outputConfig: { effort } }),
    sampled: thinking === undefined && effort === undefined,
  };
}
