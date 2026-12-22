import type { ModelCapabilities, ReasoningSupport } from "../capabilities.js";
import type { ModelInputKind } from "../content.js";
import { CachedPart, CacheRetention } from "../prompt-caching.js";
import { ReasoningEffort } from "../reasoning.js";

/**
 * What the models on Bedrock support (#1618), from their ids: known with no network call and no
 * `bedrock:ListFoundationModels` permission, so `agboss check` and `agboss gate check --models` decide
 * the same everywhere. A cross-region inference profile (`us.`, `eu.`, `apac.`, `amer.`, `global.`) is its
 * model's family. An application inference profile or a custom model (an ARN) is served only when the
 * driver's `knownModels` lists it, with the baseline a text model has.
 */

const CRIS_PREFIX = /^(?:us|eu|apac|amer|global)\./;
const ARN = /^arn:aws[a-z-]*:bedrock:/;

/** The model's id without a cross-region inference profile's prefix. */
export const baseModelOf = (model: string): string => model.replace(CRIS_PREFIX, "");

/** Claude 3.7 and 4: extended thinking by `budget_tokens`. */
const CLAUDE_THINKING = /^anthropic\.claude-(?:3-7|sonnet-4|opus-4|haiku-4)/;
/** Claude 3.5 Haiku, 3.5 Sonnet v2, 3.7 and 4: prompt caching. */
const CLAUDE_CACHING =
  /^anthropic\.claude-(?:3-5-haiku|3-5-sonnet-20241022|3-7|sonnet-4|opus-4|haiku-4)/;
const NOVA_CACHING = /^amazon\.nova-(?:micro|lite|pro|premier|2)/;
const NOVA_REASONING = /^amazon\.nova-(?:premier|2)/;
const LLAMA_VISION = /^meta\.llama(?:3-2-(?:11|90)b|4)/;

const CACHING = {
  supported: true,
  retentions: [CacheRetention.FiveMinutes],
  cachedParts: [CachedPart.SystemPrompt, CachedPart.Tools, CachedPart.History],
} as const;
const NO_CACHING = { supported: false, retentions: [], cachedParts: [] } as const;

const NO_REASONING: ReasoningSupport = {
  supported: false,
  efforts: [],
  budget: false,
  effortWithBudget: false,
  canTurnOff: true,
};

/** The inputs a family reads. */
function inputsOf(base: string): readonly ModelInputKind[] {
  if (base.startsWith("anthropic.claude")) return ["text", "image", "file"];
  if (/^amazon\.nova-(?:lite|pro|premier|2)/.test(base)) return ["text", "image", "file", "video"];
  if (LLAMA_VISION.test(base) || base.startsWith("mistral.pixtral")) return ["text", "image"];
  return ["text"];
}

function reasoningOf(base: string): ReasoningSupport {
  if (CLAUDE_THINKING.test(base))
    return {
      supported: true,
      efforts: [],
      budget: true,
      effortWithBudget: false,
      canTurnOff: true,
    };
  if (NOVA_REASONING.test(base))
    return {
      supported: true,
      efforts: [ReasoningEffort.Low, ReasoningEffort.Medium, ReasoningEffort.High],
      budget: false,
      effortWithBudget: false,
      canTurnOff: true,
    };
  // DeepSeek-R1 always reasons: its `reasoningContent` comes with no setting to ask for it, and none to shape it
  if (base.startsWith("deepseek.r1"))
    return {
      supported: true,
      efforts: [],
      budget: false,
      effortWithBudget: false,
      canTurnOff: true,
    };
  return NO_REASONING;
}

const CHAT_FAMILY =
  /^(?:anthropic\.claude|amazon\.nova-(?:micro|lite|pro|premier|2)|deepseek\.|meta\.llama|mistral\.|cohere\.command|ai21\.|openai\.gpt-oss|qwen\.|writer\.)/;

/** What a model of a family supports. */
function capabilitiesOfFamily(model: string, base: string): ModelCapabilities {
  const caching = CLAUDE_CACHING.test(base) || NOVA_CACHING.test(base);
  return {
    model,
    inputs: inputsOf(base),
    parameters: ["temperature", "max_tokens"],
    reasoning: reasoningOf(base),
    promptCaching: caching ? CACHING : NO_CACHING,
  };
}

/**
 * What `model` supports; `undefined` when it is served by no family known here (and, for an ARN, not listed
 * in `knownModels`).
 */
export function bedrockCapabilitiesOf(
  model: string,
  knownModels: readonly string[] | undefined,
): ModelCapabilities | undefined {
  if (ARN.test(model))
    return knownModels?.includes(model) === true
      ? { model, inputs: ["text", "image", "file"], parameters: ["temperature", "max_tokens"] }
      : undefined;
  const base = baseModelOf(model);
  return CHAT_FAMILY.test(base) ? capabilitiesOfFamily(model, base) : undefined;
}
