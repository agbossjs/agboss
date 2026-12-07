import type { DtoClass } from "../../dto/types.js";
import { jsonSchemaOf, validate } from "../../dto/schema.js";

/**
 * `$0` structural synthesis (#870): inputs a DTO accepts, made from its constraints alone — the
 * lowest valid value of every required field, and one variant per bounded field at its upper bound.
 * Nothing is observed and nothing expected: a valid shape, not a meaning.
 */

type Schema = Readonly<Record<string, unknown>>;

const isSchema = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const numberOf = (schema: Schema, key: string): number | undefined =>
  typeof schema[key] === "number" ? schema[key] : undefined;

const stringOf = (schema: Schema, isUpper: boolean): string =>
  "a".repeat(
    isUpper
      ? (numberOf(schema, "maxLength") ?? 1)
      : Math.max(numberOf(schema, "minLength") ?? 1, 1),
  );

const numericOf = (schema: Schema, isUpper: boolean): number =>
  isUpper
    ? (numberOf(schema, "maximum") ?? numberOf(schema, "minimum") ?? 0)
    : (numberOf(schema, "minimum") ?? 0);

const enumOf = (values: readonly unknown[], isUpper: boolean): unknown =>
  values[isUpper ? values.length - 1 : 0];

/** The value of a typed schema at its lowest (`isUpper` false) or upper bound. */
function typedValueOf(schema: Schema, isUpper: boolean): unknown {
  switch (schema.type) {
    case "string":
      return stringOf(schema, isUpper);
    case "integer":
    case "number":
      return numericOf(schema, isUpper);
    case "boolean":
      return isUpper;
    case "array":
      return arrayOf(schema, isUpper);
    case "object":
      return objectOf(schema, undefined);
    default:
      return undefined;
  }
}

/** The value of a schema at its lowest (`isUpper` false) or upper bound; undefined when the schema is not synthesizable. */
function valueOf(schema: Schema, isUpper: boolean): unknown {
  const variants = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(variants) && isSchema(variants[0])) return valueOf(variants[0], isUpper);
  if (Array.isArray(schema.enum)) return enumOf(schema.enum as unknown[], isUpper);
  return typeof schema.format === "string" ? undefined : typedValueOf(schema, isUpper);
}

function arrayOf(schema: Schema, isUpper: boolean): unknown {
  const count = isUpper ? (numberOf(schema, "maxItems") ?? 1) : (numberOf(schema, "minItems") ?? 0);
  const items = isSchema(schema.items) ? schema.items : {};
  return Array.from({ length: Math.min(count, 3) }, () => valueOf(items, false));
}

/** The object at the lower bounds; `upper` names the one property taken at its upper bound. */
function objectOf(schema: Schema, upper: string | undefined): unknown {
  const properties = isSchema(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const entries = Object.entries(properties).filter(([key]) => required.has(key));
  return Object.fromEntries(
    entries.map(([key, field]) => [
      key,
      isSchema(field) ? valueOf(field, key === upper) : undefined,
    ]),
  );
}

/** The properties whose upper bound differs from the lower one. */
function boundedProperties(schema: Schema): readonly string[] {
  const properties = isSchema(schema.properties) ? schema.properties : {};
  return Object.entries(properties)
    .filter(
      ([, field]) =>
        isSchema(field) &&
        JSON.stringify(valueOf(field, true)) !== JSON.stringify(valueOf(field, false)),
    )
    .map(([key]) => key);
}

/** What a DTO's inputs came to: the valid ones, and the issues of those it refused. */
export interface StructuralInputs {
  readonly inputs: readonly unknown[];
  readonly refused: readonly string[];
}

/** Inputs of `dto` at the lower bounds and, per bounded field, at its upper bound, each checked by the DTO; at most `count`. */
export function structuralInputsOf(dto: DtoClass, count: number): StructuralInputs {
  const schema = jsonSchemaOf(dto);
  const candidates = [
    objectOf(schema, undefined),
    ...boundedProperties(schema).map((key) => objectOf(schema, key)),
  ];
  const inputs: unknown[] = [];
  const refused: string[] = [];
  for (const candidate of candidates) {
    try {
      validate(dto, candidate);
      if (!inputs.some((known) => JSON.stringify(known) === JSON.stringify(candidate)))
        inputs.push(candidate);
    } catch {
      refused.push(`${dto.name}: a synthesized input no field decorator accepts`);
    }
  }
  return { inputs: inputs.slice(0, count), refused };
}
