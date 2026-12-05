import { ConfigError } from "../core/error-families/config-errors.js";
import type { Thinking } from "../config/types.js";

/** How hard a model thinks before it answers. */
export enum ReasoningEffort {
  Minimal = "minimal",
  Low = "low",
  Medium = "medium",
  High = "high",
  ExtraHigh = "xhigh",
}

/** A thinking budget in tokens. */
export interface ReasoningBudget {
  readonly tokens: number;
}

/**
 * `Reasoning.on({ budget, effort? })` or `Reasoning.on({ effort })` (#1462): thinking has a bound. A `budget` is
 * counted on top of `maxTokens`; an effort alone is for a model whose `maxTokens` already bounds completion and
 * thinking together (OpenAI `o3`, `gpt-5`, Gemini 3, OpenRouter), its worst case is `maxTokens`.
 */
export type ReasoningOnOptions =
  | { readonly effort?: ReasoningEffort; readonly budget: ReasoningBudget }
  | { readonly effort: ReasoningEffort; readonly budget?: undefined };

/** Whether and how a model reasons: on, with a budget, or off. */
export type Reasoning = ({ readonly kind: "on" } & ReasoningOnOptions) | { readonly kind: "off" };

export const Reasoning = {
  on(options: ReasoningOnOptions): Reasoning {
    // read as given: plain JavaScript may leave both out, or give anything
    const { budget } = options as { readonly budget?: ReasoningBudget };
    if (budget === undefined) {
      if (
        options.effort === undefined ||
        !Object.values(ReasoningEffort).includes(options.effort)
      ) {
        throw new ConfigError.Reasoning({
          message:
            "[limits.reasoning-unbounded] Reasoning.on needs a budget or an effort: Reasoning.on({ budget: { tokens: 2048 } }) or Reasoning.on({ effort: ReasoningEffort.Low }) — thinking is paid in tokens and has a bound",
        });
      }
      return Object.freeze({ kind: "on", ...options });
    }
    if (!(Number.isInteger(budget.tokens) && budget.tokens > 0)) {
      throw new ConfigError.Reasoning({
        message: `a reasoning budget is a positive whole number of tokens, got ${String(budget.tokens)}`,
      });
    }
    return Object.freeze({ kind: "on", ...options });
  },
  off(): Reasoning {
    return Object.freeze({ kind: "off" });
  },
};

/** Today's component `thinking` (until #152 brings `reasoning` to the decorators) as a `Reasoning`. */
export function reasoningOfThinking(thinking: Thinking): Reasoning {
  if (typeof thinking === "object") {
    return "kind" in thinking
      ? (thinking as Reasoning)
      : Reasoning.on({ budget: { tokens: thinking.budgetTokens } });
  }
  // plain JavaScript and a profile's file may give anything: only "none" is a level
  if ((thinking as string) !== "none")
    throw new ConfigError.Reasoning({ message: 'unknown thinking level: only "none" is a level' });
  return Reasoning.off();
}

/** How a reasoning setting reads in messages and the startup log. */
export function reasoningLabel(reasoning: Reasoning): string {
  switch (reasoning.kind) {
    case "off":
      return "off";
    case "on":
      return `on(${[
        ...(reasoning.effort === undefined ? [] : [`effort ${reasoning.effort}`]),
        ...(reasoning.budget === undefined
          ? []
          : [`budget ${String(reasoning.budget.tokens)} tokens`]),
      ].join(", ")})`;
  }
}
