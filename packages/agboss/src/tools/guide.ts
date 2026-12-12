/**
 * A trusted guide attached to a valid tool output (#1527): `return withToolGuide(dto, "Prefer
 * read-file-tool for reading files")`. The guide rides on the object under a non-enumerable
 * `Symbol.for("agboss.toolGuide")` — never a field, so the output DTO's shape, validation and JSON stay
 * what they are — and the framework takes it off before the output is validated: whoever reads the
 * output (a caller, a record, a judge) sees the pure DTO; only the agent's model reads the guide, as a
 * `<system-reminder>`. No module state (#1460): the guide lives on the object it was given to.
 */

const GUIDE = Symbol.for("agboss.toolGuide");

/** The output with `guide` attached for the agent's model: the same object, its fields untouched. */
export function withToolGuide<T extends object>(output: T, guide: string): T {
  // a JavaScript caller may pass anything: only an object carries a guide
  const given: unknown = output;
  if (typeof given !== "object" || given === null)
    throw new TypeError("withToolGuide: the output must be an object (a DTO instance)");
  if (typeof guide !== "string" || guide === "")
    throw new TypeError("withToolGuide: guide must be a non-empty string");
  if (!Object.isExtensible(output))
    throw new TypeError(
      "withToolGuide: the output is frozen or sealed — attach the guide before freezing it",
    );
  Object.defineProperty(output, GUIDE, { value: guide, enumerable: false, configurable: true });
  return output;
}

/** A value and the guide it carried, taken off it. */
export interface GuidedValue {
  readonly value: unknown;
  readonly guide?: string;
}

/**
 * The guide a value carries, taken off it (framework code only): the value comes back without the
 * symbol, so nothing downstream ever sees it; a value with none is returned as it is.
 */
export function takenGuideOf(value: unknown): GuidedValue {
  if (typeof value !== "object" || value === null) return { value };
  const descriptor = Object.getOwnPropertyDescriptor(value, GUIDE);
  if (descriptor === undefined) return { value };
  Reflect.deleteProperty(value, GUIDE);
  const guide: unknown = descriptor.value;
  return typeof guide === "string" ? { value, guide } : { value };
}
