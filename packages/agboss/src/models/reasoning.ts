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

/** `Reasoning.on({ budget, effort? })`: the budget is required — thinking has a bound (#1462), an effort goes with it where the model takes both. */
export interface ReasoningOnOptions {
  readonly effort?: ReasoningEffort;
  readonly budget: ReasoningBudget;
}

/** Whether and how a model reasons: on, with a budget, or off. */
export type Reasoning = ({ readonly kind: "on" } & ReasoningOnOptions) | { readonly kind: "off" };

export const Reasoning = {
  on(options: ReasoningOnOptions): Reasoning {
    // read as given: plain JavaScript may leave the budget out, or give anything
    const budget = options.budget as ReasoningBudget | undefined;
    if (budget === undefined) {
      throw new ConfigError.Reasoning({
        message:
          "[limits.reasoning-unbounded] Reasoning.on needs a budget: Reasoning.on({ budget: { tokens: 2048 } }) — thinking is paid in tokens and has a bound",
      });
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
      ? thinking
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
        `budget ${String(reasoning.budget.tokens)} tokens`,
      ].join(", ")})`;
  }
}
