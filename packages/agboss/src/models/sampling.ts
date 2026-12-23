import { isDriverOptions, modelProviderOf } from "./model-provider.decorator.js";
import type { ResolvedModelSettings } from "../config/types.js";

/**
 * A model's temperature (review 0.1.4 Q2): unset unless a component, its workflow or its application sets one, so a
 * provider that sends none when none is set (Azure OpenAI: a reasoning model refuses one) is never handed a default.
 * Every other provider sends `DEFAULT_TEMPERATURE` for an unset one, as it always has.
 */
export const DEFAULT_TEMPERATURE = 0;

/** The temperature a provider that always sends one sends: the set one, else `DEFAULT_TEMPERATURE`. */
export const temperatureOf = (settings: Pick<ResolvedModelSettings, "temperature">): number =>
  settings.temperature ?? DEFAULT_TEMPERATURE;

/** The drivers that send no temperature a use left unset: Azure OpenAI's (`azure/azure-wire.ts`). */
const OMITS_UNSET_TEMPERATURE: ReadonlySet<string> = new Set(["azure-openai"]);

/** The dialect of the driver of the provider named `name` among `providers`; none for a transport or no such one. */
function dialectOf(providers: readonly object[], name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const options = providers.map((cls) => modelProviderOf(cls)).find((one) => one.name === name);
  return options !== undefined && isDriverOptions(options) ? options.driver.dialect : undefined;
}

/**
 * The temperature the provider of `settings` (among `providers`) sends: none for one left unset on a driver that
 * sends none, else `temperatureOf`. What a manifest records, so it attests what goes on the wire (an explicit 0 and
 * an unset one differ on Azure). A transport provider sends the default, as every provider did.
 */
export const sentTemperatureOf = (
  settings: Pick<ResolvedModelSettings, "temperature" | "modelProvider">,
  providers: readonly object[],
): number | undefined =>
  OMITS_UNSET_TEMPERATURE.has(dialectOf(providers, settings.modelProvider) ?? "")
    ? settings.temperature
    : temperatureOf(settings);
