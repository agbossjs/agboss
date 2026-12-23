import type { PiiFinding } from "./masking.js";
import type { SensitiveValue } from "./policy-set.js";

/** Every place of `text` a known sensitive value stands at (#120 AC13). */
export function valueFindings(
  text: string,
  values: readonly SensitiveValue[],
  key: string,
  previousKey: string | undefined,
): PiiFinding[] {
  return values.flatMap((sensitive) => {
    // Stryker disable next-line ArrayDeclaration: equivalent: a text in the place of no findings is dropped as no finding (it has no range)
    const found: PiiFinding[] = [];
    if (sensitive.value.length < 2) return found;
    for (
      let at = text.indexOf(sensitive.value);
      at >= 0;
      at = text.indexOf(sensitive.value, at + 1)
    ) {
      const { label, action } = sensitive;
      found.push({
        start: at,
        end: at + sensitive.value.length,
        label,
        action,
        key,
        previousKey,
        policy: label,
        rank: -2,
      });
    }
    return found;
  });
}
