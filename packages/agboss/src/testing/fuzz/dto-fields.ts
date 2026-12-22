import type { DtoClass, ElementSpec, FieldSpec } from "../../dto/types.js";
import { valuesOfScalar } from "./dto-scalars.js";
import { keyOf, type FuzzRng } from "./fuzz-rng.js";
import { defined } from "../defined.js";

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
export type NestedValues = (dto: DtoClass) => readonly unknown[];

/** How many more items than `minItems` an unbounded list is tried with. */
const OPEN_LIST_EXTRA = 2;

/** The first of `values` as the nominal one, the rest as boundaries. */
const split = (values: readonly unknown[]): FieldCandidates => ({
  nominal: values.slice(0, 1),
  boundary: values.slice(1),
});

/** The values of one element of a list or a nested field. */
function elementValues(element: ElementSpec, rng: FuzzRng, nested: NestedValues): FieldCandidates {
  switch (element.kind) {
    case "enum":
      return split(element.values);
    case "dto":
      return split(nested(element.dto));
    case "scalar":
      return split(valuesOfScalar(element.scalar, {}, rng));
  }
}

/** A list of `length` elements, cycling through the element's values from `offset`. */
const listOf = (values: readonly unknown[], length: number, offset: number): unknown[] =>
  Array.from({ length }, (_, at) => values[(at + offset) % values.length]);

/** A `@List` field: at `minItems`, at `maxItems` (an unbounded one a little above `minItems`). */
function listValues(field: FieldSpec, rng: FuzzRng, nested: NestedValues): FieldCandidates {
  const { minItems = 0, maxItems } = field.settings;
  // a list field always records its element
  const made = elementValues(defined(field.element), rng, nested);
  const values = [...made.nominal, ...made.boundary];
  const top = maxItems ?? minItems + OPEN_LIST_EXTRA;
  const middle = Math.min(top, Math.max(minItems, 1));
  return {
    nominal: [listOf(values, middle, 0)],
    boundary: [listOf(values, minItems, 0), listOf(values, top, 1)],
  };
}

/** The field's values before its example and its optional absence are added. */
function presentValues(field: FieldSpec, rng: FuzzRng, nested: NestedValues): FieldCandidates {
  switch (field.kind) {
    case "one-of":
      return split(defined(field.settings.values));
    case "nested":
      return elementValues(defined(field.element), rng, nested);
    case "list-of":
      return listValues(field, rng, nested);
    default:
      return split(valuesOfScalar(field.kind, field.settings, rng));
  }
}

/** `values` without the ones `seen` already holds, each kept once. */
function distinctOf(values: readonly unknown[], seen: Set<string>): unknown[] {
  return values.filter((value) => {
    const key = keyOf(value);
    const isNew = !seen.has(key);
    seen.add(key);
    return isNew;
  });
}

/**
 * The values of `field`: its `example` first when it has one, an optional field's absence as a
 * boundary, each value once. A required field with no value at all is a `RangeError` the
 * generator names as the DTO's constraint.
 */
export function fieldCandidates(
  field: FieldSpec,
  rng: FuzzRng,
  nested: NestedValues,
): FieldCandidates {
  const made = presentValues(field, rng, nested);
  const example = field.settings.example;
  const seen = new Set<string>();
  const nominal = distinctOf(
    example === undefined ? made.nominal : [example, ...made.nominal],
    seen,
  );
  const boundary = distinctOf(field.optional ? [...made.boundary, undefined] : made.boundary, seen);
  if (nominal.length + boundary.length === 0)
    throw new RangeError(`no ${field.kind} value keeps its constraints`);
  return { nominal, boundary };
}
