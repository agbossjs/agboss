import type { ModelCapabilities } from "../capabilities.js";

/**
 * What the Azure OpenAI models support (#1618). No table of model families decides it (review 0.1.4 I-6): every
 * model is served, in every mode, and its inputs, parameters, reasoning and caching are the provider's to say — a
 * setting it refuses is its typed error (an `AzureError` of status 400), so a model of a new generation (`gpt-6`)
 * is never refused at check for a list that has not heard of it.
 */

/** The API's mode: classic deployment URLs, the unified `/openai/v1`, or Azure AI Foundry's `/models`. */
export type AzureEndpointMode = "deployments" | "v1" | "foundry";

/**
 * Whether a canonical model name is an OpenAI reasoning model, for the body of a request whose reasoning is off: its
 * answer bounded by `max_completion_tokens`, with no `temperature`. Not a capability: nothing is refused by it.
 */
const REASONING_MODEL = /^(?:o1|o3|o4|gpt-5)/;
export const isReasoningModel = (model: string): boolean => REASONING_MODEL.test(model);

/** What `model` supports: nothing declared, so nothing refused before the provider answers. */
export const azureCapabilitiesOf = (model: string): ModelCapabilities => ({ model });
