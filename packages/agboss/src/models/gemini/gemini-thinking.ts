import { ConfigError } from "../../core/error-families/config-errors.js";
import { geminiVersionOf, reasoningSupportOf } from "./gemini-capabilities.js";
import type { Reasoning } from "../reasoning.js";

/**
 * `Reasoning` (#1462) on the Gemini wire (#1518): a budget of tokens on Gemini 2.5 (`thinkingBudget`, 0
 * turns the thinking off where the model can), a level on Gemini 3 (`thinkingLevel`). A setting the model
 * cannot take is the startup check's `model.unsupported-setting`; the same refusal here keeps a request
 * that skipped it from being sent as a nearby one.
 */

/** The thinking of a request: its `thinkingConfig` and the tokens the budget adds to `maxOutputTokens`. */
export interface GeminiThinking {
  readonly thinkingConfig?: Readonly<Record<string, unknown>>;
  readonly extraOutputTokens: number;
}

const NONE: GeminiThinking = { extraOutputTokens: 0 };

const refused = (model: string, setting: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `${model} cannot take ${setting}` });

/**
 * The thinking `reasoning` asks of `model`. A budget is counted on top of `maxTokens`, so it is added to
 * the output ceiling; an effort alone shares `maxTokens` with the answer, as Gemini 3's ceiling does.
 */
export function thinkingOf(reasoning: Reasoning, model: string): GeminiThinking {
  const version = geminiVersionOf(model);
  const support = reasoningSupportOf(model, version ?? 0);
  if (reasoning.kind === "off") {
    if (!support.supported) return NONE;
    if (!support.canTurnOff) throw refused(model, "Reasoning.off(): its thinking is mandatory");
    return { thinkingConfig: { thinkingBudget: 0 }, extraOutputTokens: 0 };
  }
  if (!support.supported) throw refused(model, "Reasoning.on(…): it does not think");
  if (reasoning.budget !== undefined) {
    if (!support.budget || reasoning.effort !== undefined)
      throw refused(model, "a thinking budget with that effort");
    return {
      thinkingConfig: { thinkingBudget: reasoning.budget.tokens },
      extraOutputTokens: reasoning.budget.tokens,
    };
  }
  if (!support.efforts.includes(reasoning.effort))
    throw refused(model, `the thinking effort ${reasoning.effort}`);
  return { thinkingConfig: { thinkingLevel: reasoning.effort }, extraOutputTokens: 0 };
}
