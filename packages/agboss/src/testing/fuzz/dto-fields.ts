import type { DtoClass, ElementSpec, FieldSpec } from "../../dto/types.js";
import { candidatesOfScalar } from "./dto-scalars.js";
import { UnsupportedPatternError } from "./dto-regex.js";
import { keyOf, type FuzzRng } from "./fuzz-rng.js";

/**
 * The values one `@Dto` field is fuzzed with (#1623): the value a caller would typically send first
 * (`nominal`), then the edges of the field's constraints (`boundary`) — an optional field's absence,
 * every `@Enum` value, a list at `minItems` and `maxItems`, a nested DTO's own boundary values.
 */
export interface FieldCandidates {
  readonly nominal: readonly unknown[];
  readonly boundary: readonly unknown[];
}

/** The DTO values a nested field or a list element takes (the generator itself, recursively). */
export type NestedValues = (dto: DtoClass, rng: FuzzRng) => readonly unknown[];

/** A field no value can be made for: the constraint, named for `[fuzz.dto-unsatisfiable]`. */
export class UnsatisfiableFieldError extends Error {
  override name = "UnsatisfiableFieldError";
}

/** How many more items than `minItems` an unbounded list is tried with. */
const OPEN_LIST_EXTRA = 2;

/** The values of one element of a list or a nested field. */
function elementValues(element: ElementSpec, rng: FuzzRng, nested: NestedValues): FieldCandidates {
  switch (element.kind) {
    case "enum":
      return { nominal: element.values.slice(0, 1), boundary: element.values.slice(1) };
    case "dto": {
      const [first, ...rest] = nested(element.dto, rng);
      return { nominal: first === undefined ? [] : [first], boundary: rest };
    }
    case "scalar":
      return candidatesOfScalar(element.scalar, {}, rng);
  }
}

/** A list of `length` elements, cycling through the element's values. */
function listOf(values: readonly unknown[], length: number, offset: number): unknown[] {
  return Array.from({ length }, (_, at) => values[(at + offset) % values.length]);
}

/** A `@List` field: at `minItems`, at `maxItems` (an unbounded one a little above `minItems`). */
function listValues(field: FieldSpec, rng: FuzzRng, nested: NestedValues): FieldCandidates {
  const { minItems = 0, maxItems } = field.settings;
  const element = field.element;
  if (element === undefined) return { nominal: [[]], boundary: [] };
  const made = elementValues(element, rng, nested);
  const values = [...made.nominal, ...made.boundary];
  if (values.length === 0) {
    if (minItems === 0) return { nominal: [[]], boundary: [] };
    throw new UnsatisfiableFieldError(`field "${field.name}": no element value can be made`);
  }
  const top = maxItems ?? minItems + OPEN_LIST_EXTRA;
  const middle = Math.min(top, Math.max(minItems, 1));
  return {
    nominal: [listOf(values, middle, 0)],
    boundary: [listOf(values, minItems, 0), listOf(values, top, 1)],
  };
}

/** The field's values before its optional absence is added. */
function presentValues(field: FieldSpec, rng: FuzzRng, nested: NestedValues): FieldCandidates {
  switch (field.kind) {
    case "one-of": {
      const values = field.settings.values ?? [];
      return { nominal: values.slice(0, 1), boundary: values.slice(1) };
    }
    case "nested":
      return field.element === undefined
        ? { nominal: [], boundary: [] }
        : elementValues(field.element, rng, nested);
    case "list-of":
      return listValues(field, rng, nested);
    default:
      try {
        return candidatesOfScalar(field.kind, field.settings, rng);
      } catch (error) {
        if (!(error instanceof UnsupportedPatternError)) throw error;
        throw new UnsatisfiableFieldError(
          `field "${field.name}": its pattern cannot be generated (${error.message})`,
        );
      }
  }
}

/**
 * The values of `field`: its `example` first when it has one, an optional field's absence as a
 * boundary. A required field with no value at all is an `UnsatisfiableFieldError`.
 */
export function fieldCandidates(
  field: FieldSpec,
  rng: FuzzRng,
  nested: NestedValues,
): FieldCandidates {
  const made = presentValues(field, rng, nested);
  const example = field.settings.example;
  const nominal = example === undefined ? made.nominal : [example, ...made.nominal];
  const boundary = field.optional ? [...made.boundary, undefined] : made.boundary;
  const seen = new Set<string>();
  const distinct = (values: readonly unknown[]): unknown[] =>
    values.filter((value) => {
      const key = keyOf(value);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const result = { nominal: distinct(nominal), boundary: distinct(boundary) };
  if (result.nominal.length === 0 && result.boundary.length === 0 && !field.optional) {
    throw new UnsatisfiableFieldError(
      `field "${field.name}": no ${field.kind} value keeps its constraints`,
    );
  }
  return result;
}
