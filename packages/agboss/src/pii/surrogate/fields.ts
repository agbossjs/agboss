import { scalarSchemas } from "../../dto/formats.js";
import type { FieldKind, FieldSpec, ScalarKind } from "../../dto/types.js";
import {
  failed,
  FIELD_UNSUPPORTED,
  PATTERN_UNSUPPORTED,
  type FieldSurrogateInput,
} from "./field-types.js";
import { UnsupportedPattern } from "./pattern.js";
import { candidatesOf } from "./scalars.js";

export { type FieldSurrogateGenerator, type FieldSurrogateInput } from "./field-types.js";

/**
 * A value a DTO field accepts, for a `{ sensitive: PiiAction.* }` field that history kept only as a
 * placeholder, a token or a partial mask (#885): one value of the field's own type and limits —
 * number, enum, `@Email`, `@PhoneNumber`, `@Text({ pattern })`, … — never the masked text. Every
 * value is checked against the field's own runtime schema before it is used, and a field no value
 * can be made for fails closed: the error names the DTO and the field, never a value.
 */

/** Whether the field's own runtime schema accepts a value (a kind with no schema of its own accepts none). */
const accepts = (field: FieldSpec, value: unknown): boolean =>
  Object.hasOwn(scalarSchemas, field.kind) &&
  scalarSchemas[field.kind as ScalarKind](field.settings).safeParse(value).success;

/** The first candidate of the field's kind that its schema accepts (four attempts each); `undefined` when none. */
function firstAccepted(input: FieldSurrogateInput): unknown {
  for (const candidate of candidatesOf(input.field.kind as ScalarKind, input))
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const value = candidate(attempt === 0 ? input.stream : input.stream.attempt(attempt));
      if (value !== undefined && accepts(input.field, value)) return value;
    }
  return undefined;
}

/** The field's `example` when it is valid; else the closed failure. */
function viaExample(input: FieldSurrogateInput, code: string, reason: string): unknown {
  const { example } = input.field.settings;
  return accepts(input.field, example) ? example : failed(code, input, reason);
}

const GIVE_WAY = "give the field an example or a surrogate generator";

function scalarValueOf(input: FieldSurrogateInput): unknown {
  try {
    const value = firstAccepted(input);
    if (value !== undefined) return value;
  } catch (error) {
    if (!(error instanceof UnsupportedPattern)) throw error;
    return viaExample(input, PATTERN_UNSUPPORTED, `its pattern uses ${error.reason}: ${GIVE_WAY}`);
  }
  return input.field.settings.pattern === undefined
    ? viaExample(input, FIELD_UNSUPPORTED, "no value fits its limits")
    : viaExample(
        input,
        PATTERN_UNSUPPORTED,
        `no value of its pattern fits its length limits: ${GIVE_WAY}`,
      );
}

function numberOf(input: FieldSurrogateInput, isInteger: boolean): number {
  const { min, max } = input.field.settings;
  const low = min ?? (max === undefined ? 0 : Math.min(0, max));
  const high = max ?? low + 99_999;
  const first = isInteger ? Math.ceil(low) : low;
  const last = isInteger ? Math.floor(high) : high;
  if (first > last) return failed(FIELD_UNSUPPORTED, input, "its min is above its max");
  const span = last - first;
  if (isInteger) return first + input.stream.below(Math.min(span, Number.MAX_SAFE_INTEGER - 1) + 1);
  const step = input.stream.below(1_000_001) / 1_000_000;
  return Math.min(last, Math.max(first, Math.round((first + step * span) * 10_000) / 10_000));
}

function enumValueOf(input: FieldSurrogateInput): unknown {
  const values = input.field.settings.values ?? [];
  return values.length === 0
    ? failed(FIELD_UNSUPPORTED, input, "it has no values")
    : input.stream.pick(values);
}

const noOneValue = (input: FieldSurrogateInput): never =>
  failed(FIELD_UNSUPPORTED, input, "a list or a nested field has no one surrogate value");

/** The makers of the kinds that are none of the scalars with a text form. */
const BY_KIND: Partial<Record<FieldKind, (input: FieldSurrogateInput) => unknown>> = {
  "one-of": enumValueOf,
  flag: (input) => input.stream.below(2) === 1,
  integer: (input) => numberOf(input, true),
  decimal: (input) => numberOf(input, false),
  "list-of": noOneValue,
  nested: noOneValue,
};

/** What the project's generator made for the field, checked like any value; `undefined` when it gave none. */
function customValueOf(input: FieldSurrogateInput): unknown {
  const value = input.custom?.({ dto: input.dto, field: input.field.name, stream: input.stream });
  if (value === undefined) return undefined;
  const isChecked = Object.hasOwn(scalarSchemas, input.field.kind);
  return !isChecked || accepts(input.field, value)
    ? value
    : failed(
        FIELD_UNSUPPORTED,
        input,
        "its surrogate generator made a value the field does not accept",
      );
}

/** The value of one sensitive field: valid for its type and limits, the same for the same input. */
export function fieldSurrogateOf(input: FieldSurrogateInput): unknown {
  return customValueOf(input) ?? (BY_KIND[input.field.kind] ?? scalarValueOf)(input);
}
