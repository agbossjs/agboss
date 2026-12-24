import type { ModelCapabilities } from "../capabilities.js";

/**
 * What the models on Bedrock support (#1618), known with no network call and no `bedrock:ListFoundationModels`
 * permission, so `agboss check` and `agboss gate check --models` decide the same everywhere. No table of model
 * families decides it (review 0.1.4 I-6): a model's inputs, reasoning and caching are the provider's to say, and a
 * setting it refuses is its typed error (a `BedrockError` of status 400) — a model of a new generation is never
 * refused at check for a list that has not heard of it. Every Converse model takes `temperature` and `maxTokens`.
 * An application inference profile or a custom model (an ARN) is served only when the driver's `knownModels`
 * lists it, with the baseline a text model has.
 */

const CRIS_PREFIX = /^(?:us|eu|apac|amer|global)\./;
const ARN = /^arn:aws[a-z-]*:bedrock:/;
const CONVERSE_PARAMETERS = ["temperature", "max_tokens"];

/** The model's id without a cross-region inference profile's prefix (`us.`, `eu.`, `apac.`, `amer.`, `global.`). */
export const baseModelOf = (model: string): string => model.replace(CRIS_PREFIX, "");

/** What `model` supports; `undefined` for an ARN the driver's `knownModels` does not list. */
export function bedrockCapabilitiesOf(
  model: string,
  knownModels: readonly string[] | undefined,
): ModelCapabilities | undefined {
  if (ARN.test(model))
    return knownModels?.includes(model) === true
      ? { model, inputs: ["text", "image", "file"], parameters: CONVERSE_PARAMETERS }
      : undefined;
  return { model, parameters: CONVERSE_PARAMETERS };
}
