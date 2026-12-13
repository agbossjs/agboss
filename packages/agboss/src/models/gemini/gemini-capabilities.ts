import type { ModelCapabilities, ReasoningSupport } from "../capabilities.js";
import type { ModelInputKind } from "../content.js";
import { ReasoningEffort } from "../reasoning.js";

/**
 * What the Gemini models support (#1518), from their names: the same on the AI Studio API and on Vertex
 * AI, known without a network call, so `agboss check` and `agboss gate check --models` decide the same
 * everywhere. A model of no chat family (an embedding, a speech or image generator, a live model) is not
 * served (`model.unknown-model`).
 */

const NOT_CHAT = /embedding|tts|live|native-audio|image|imagen|robotics/;
const FAMILY = /^gemini-(\d+(?:\.\d+)?)(?:-|$)/;

/** The model's name without a `models/` prefix: how both APIs name it in a URL. */
export const modelIdOf = (model: string): string => model.replace(/^models\//, "");

/** The version of a Gemini chat model (`gemini-2.5-flash` → 2.5); `undefined` for any other model. */
export function geminiVersionOf(model: string): number | undefined {
  const id = modelIdOf(model);
  if (NOT_CHAT.test(id)) return undefined;
  const version = FAMILY.exec(id)?.[1];
  return version === undefined ? undefined : Number(version);
}

const INPUTS: readonly ModelInputKind[] = ["text", "image", "file", "audio", "video"];

/** Gemini 3 thinks by `thinkingLevel`; Gemini 2.5 by `thinkingBudget`; older ones do not think. */
export function reasoningSupportOf(model: string, version: number): ReasoningSupport {
  if (version >= 3)
    return {
      supported: true,
      efforts: [
        ReasoningEffort.Minimal,
        ReasoningEffort.Low,
        ReasoningEffort.Medium,
        ReasoningEffort.High,
      ],
      budget: false,
      effortWithBudget: false,
      canTurnOff: false,
    };
  if (version >= 2.5)
    return {
      supported: true,
      efforts: [],
      budget: true,
      effortWithBudget: false,
      // 2.5 Pro cannot turn its thinking off; Flash and Flash-Lite take a budget of 0
      canTurnOff: !modelIdOf(model).includes("pro"),
    };
  return {
    supported: false,
    efforts: [],
    budget: false,
    effortWithBudget: false,
    canTurnOff: true,
  };
}

/** What `model` supports; `undefined` when it is no Gemini chat model. */
export function geminiCapabilitiesOf(model: string): ModelCapabilities | undefined {
  const version = geminiVersionOf(model);
  if (version === undefined) return undefined;
  return {
    model,
    inputs: INPUTS,
    // the canonical names, as `setting-problems` reads them: never the wire's `maxOutputTokens`
    parameters: ["temperature", "max_tokens"],
    reasoning: reasoningSupportOf(model, version),
    // the implicit cache works on its own and is read from the usage; no request setting asks for it
    promptCaching: { supported: false, retentions: [], cachedParts: [] },
  };
}
