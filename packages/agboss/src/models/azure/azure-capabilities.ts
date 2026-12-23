import type { ModelCapabilities, ReasoningSupport } from "../capabilities.js";
import type { ModelInputKind } from "../content.js";
import { CachedPart, CacheRetention } from "../prompt-caching.js";
import { ReasoningEffort } from "../reasoning.js";

/**
 * What the Azure OpenAI models support (#1618), from the canonical model's name — the OpenAI one
 * (`gpt-4.1`, `o4-mini`), never the deployment's, which an enterprise names as it likes: so the same checks
 * run behind `deployments: { "o4-mini": "corp-o4" }`. Known with no network call. A model of no chat family
 * is not served (`model.unknown-model`), unless the driver is in `foundry` mode (any model of the catalog)
 * or lists it in `knownModels`.
 */

/** The API's mode: classic deployment URLs, the unified `/openai/v1`, or Azure AI Foundry's `/models`. */
export type AzureEndpointMode = "deployments" | "v1" | "foundry";

const REASONING_MODEL = /^(?:o1|o3|o4|gpt-5)/;
const CHAT_MODEL = /^(?:gpt-4o|gpt-4\.1|gpt-4\.5|gpt-4-|gpt-4$|gpt-35|gpt-3\.5|gpt-5|o1|o3|o4)/;

/** Whether a canonical model name is a reasoning one: its answer is bounded by `max_completion_tokens`, with no `temperature`. */
export const isReasoningModel = (model: string): boolean => REASONING_MODEL.test(model);

const BASELINE: ModelCapabilities["parameters"] = ["temperature", "max_tokens"];

function reasoningOf(model: string): ReasoningSupport {
  if (!isReasoningModel(model))
    return {
      supported: false,
      efforts: [],
      budget: false,
      effortWithBudget: false,
      canTurnOff: true,
    };
  const efforts = [ReasoningEffort.Low, ReasoningEffort.Medium, ReasoningEffort.High];
  return {
    supported: true,
    efforts: model.startsWith("gpt-5") ? [ReasoningEffort.Minimal, ...efforts] : efforts,
    budget: false,
    effortWithBudget: false,
    canTurnOff: false,
  };
}

function inputsOf(model: string): readonly ModelInputKind[] {
  const audio = model.includes("audio-preview") ? (["audio"] as const) : [];
  if (/^(?:gpt-4o|gpt-4\.1|gpt-4\.5)/.test(model)) return ["text", "image", "file", ...audio];
  return /^(?:o1-mini|gpt-35|gpt-3\.5)/.test(model) ? ["text"] : ["text", "image"];
}

/** What a chat model of the OpenAI families supports. */
function openAiCapabilitiesOf(model: string): ModelCapabilities {
  if (isReasoningModel(model))
    return {
      model,
      inputs: inputsOf(model),
      // reasoning models take no `temperature`: it is not among their parameters, so a use that sets one is refused
      parameters: ["max_completion_tokens"],
      reasoning: reasoningOf(model),
    };
  const caches = /^(?:gpt-4o|gpt-4\.1)/.test(model);
  return {
    model,
    inputs: inputsOf(model),
    parameters: ["temperature", "max_tokens", "max_completion_tokens"],
    reasoning: reasoningOf(model),
    ...(caches
      ? {
          promptCaching: {
            supported: true,
            retentions: [CacheRetention.FiveMinutes, CacheRetention.OneDay],
            cachedParts: [CachedPart.SystemPrompt, CachedPart.Tools, CachedPart.History],
          },
        }
      : {}),
  };
}

/** What `model` supports; `undefined` when no family of the driver serves it. */
export function azureCapabilitiesOf(
  model: string,
  mode: AzureEndpointMode,
  knownModels: readonly string[] | undefined,
): ModelCapabilities | undefined {
  if (CHAT_MODEL.test(model)) return openAiCapabilitiesOf(model);
  // a catalog model of Foundry (Llama, Mistral, DeepSeek, Phi…) or one the driver lists: a plain chat model
  return mode === "foundry" || knownModels?.includes(model) === true
    ? { model, inputs: ["text"], parameters: BASELINE }
    : undefined;
}
