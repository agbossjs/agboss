import { isDriverOptions, modelProviderOf } from "./model-provider.decorator.js";
import type { ResolvedModelSettings } from "../config/types.js";
import type { Reasoning } from "./reasoning.js";

/**
 * A model's temperature (review 0.1.4 Q2, M-4): unset unless a component, its workflow or its application sets one, so
 * a provider that sends none when none is set (Azure OpenAI, Bedrock: some of their models refuse one) is never handed
 * a default. Every other provider sends `DEFAULT_TEMPERATURE` for an unset one, as it always has.
 */
export const DEFAULT_TEMPERATURE = 0;

/** The temperature a provider that always sends one sends: the set one, else `DEFAULT_TEMPERATURE`. */
export const temperatureOf = (settings: Pick<ResolvedModelSettings, "temperature">): number =>
  settings.temperature ?? DEFAULT_TEMPERATURE;

/** The dialects that send no temperature a use left unset (`azure/azure-wire.ts`, `bedrock/bedrock-wire.ts`). */
const OMITS_UNSET_TEMPERATURE: ReadonlySet<string | undefined> = new Set([
  "azure-openai",
  "bedrock",
]);
/** The dialects that send no temperature, not even a set one, beside reasoning. */
const NONE_WITH_REASONING: ReadonlySet<string | undefined> = new Set([
  "anthropic",
  "azure-openai",
  "bedrock",
]);

/** The temperature a driver of `dialect` sends for a use; none where it sends none. No dialect: a transport's. */
export function wireTemperatureOf(
  dialect: string | undefined,
  settings: Pick<ResolvedModelSettings, "temperature">,
  reasoning: Reasoning | undefined,
): number | undefined {
  if (reasoning?.kind === "on" && NONE_WITH_REASONING.has(dialect)) return undefined;
  return OMITS_UNSET_TEMPERATURE.has(dialect) ? settings.temperature : temperatureOf(settings);
}

/**
 * The temperature the provider of `settings` (among `providers`) sends, with the reasoning the call runs with — the
 * use's own, else its provider's. What a manifest records and `agboss describe` prints, so they attest what goes on
 * the wire. A transport provider sends the default for an unset one, as every provider did.
 */
export function sentTemperatureOf(
  settings: Pick<ResolvedModelSettings, "temperature" | "modelProvider" | "reasoning">,
  providers: readonly object[],
): number | undefined {
  const options = providers
    .map((cls) => modelProviderOf(cls))
    .find((one) => one.name === settings.modelProvider);
  const dialect =
    options !== undefined && isDriverOptions(options) ? options.driver.dialect : undefined;
  return wireTemperatureOf(dialect, settings, settings.reasoning ?? options?.reasoning);
}
