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
