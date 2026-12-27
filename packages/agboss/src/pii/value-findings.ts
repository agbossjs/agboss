import type { PiiFinding } from "./masking.js";
import type { SensitiveValue } from "./policy-set.js";
import { placesOf, readingsOf, type Reading } from "./written-text.js";

/** Every place of `text` a known sensitive value stands at (#120 AC13), also written with the escapes of JSON (#1774). */
export function valueFindings(
  text: string,
  values: readonly SensitiveValue[],
  key: string,
  previousKey: string | undefined,
): PiiFinding[] {
  // a value of one character would be found everywhere
  const known = values.filter(({ value }) => value.length >= 2);
  let readings: Reading[] | undefined;
  return known.flatMap(({ value, label, action }) => {
    readings ??= [...readingsOf(text)];
    return placesOf(text, readings, value).map((place) => ({
      ...place,
      label,
      action,
      key,
      previousKey,
      policy: label,
      rank: -2,
    }));
  });
}
