/**
 * The answer of an MCP tool in a dry run (#1708, ADR-0046): a value made from the tool's own JSON
 * `outputSchema`, the same for the same schema (never random). In order: `default`, `examples[0]`,
 * `const`, `enum[0]`, else the smallest value of the type that still meets its limits (`minLength`,
 * `minimum`, `minItems`, `required`, …). A small fixed set of `format`s has constants, the dates from
 * the application's clock. Anything it cannot make with certainty is `{ keyword }`: the caller refuses
 * the run naming that keyword — a value that might not fit the schema is never given out.
 */

/** A value, or the keyword of the schema the value could not be made for. */
export type SchemaValue = { readonly value: unknown } | { readonly keyword: string };

const MAX_DEPTH = 12;

const FORMATS: Readonly<Record<string, (now: Date) => string>> = {
  "date-time": (now) => now.toISOString(),
  date: (now) => now.toISOString().slice(0, 10),
  uuid: () => "00000000-0000-4000-8000-000000000000",
  email: () => "user@example.invalid",
  uri: () => "https://example.invalid/",
};

interface Schema {
  readonly $ref?: unknown;
  readonly not?: unknown;
  readonly default?: unknown;
  readonly examples?: unknown;
  readonly const?: unknown;
  readonly enum?: unknown;
  readonly allOf?: unknown;
  readonly oneOf?: unknown;
  readonly anyOf?: unknown;
  readonly type?: unknown;
  readonly format?: unknown;
  readonly pattern?: unknown;
  readonly minLength?: unknown;
  readonly maxLength?: unknown;
  readonly multipleOf?: unknown;
  readonly minimum?: unknown;
  readonly maximum?: unknown;
  readonly exclusiveMinimum?: unknown;
  readonly exclusiveMaximum?: unknown;
  readonly minItems?: unknown;
  readonly uniqueItems?: unknown;
  readonly prefixItems?: unknown;
  readonly items?: unknown;
  readonly minProperties?: unknown;
  readonly properties?: unknown;
  readonly required?: unknown;
}

const fail = (keyword: string): SchemaValue => ({ keyword });

const numberOf = (value: unknown): number | undefined =>
  typeof value === "number" ? value : undefined;

function stringValue(schema: Schema, now: Date): SchemaValue {
  const format = schema.format;
  if (typeof format === "string") {
    const make = Object.hasOwn(FORMATS, format) ? FORMATS[format] : undefined;
    return make === undefined ? fail("format") : { value: make(now) };
  }
  if (schema.pattern !== undefined) return fail("pattern");
  const min = numberOf(schema.minLength) ?? 0;
  const max = numberOf(schema.maxLength);
  if (max !== undefined && max < min) return fail("maxLength");
  return { value: "a".repeat(min) };
}

/** The smallest number at or above the lower bounds, a multiple of `multipleOf`. */
function lowestNumber(schema: Schema, step: number | undefined): number {
  const min = numberOf(schema.minimum) ?? 0;
  const exclusiveMin = numberOf(schema.exclusiveMinimum);
  const lower =
    exclusiveMin !== undefined && Math.max(min, 0) <= exclusiveMin
      ? Math.floor(exclusiveMin) + 1
      : Math.max(min, 0);
  return step === undefined ? lower : Math.ceil(lower / step) * step;
}

function isBelowMaximum(schema: Schema, value: number): boolean {
  const max = numberOf(schema.maximum);
  const exclusiveMax = numberOf(schema.exclusiveMaximum);
  return (
    (max === undefined || value <= max) && (exclusiveMax === undefined || value < exclusiveMax)
  );
}

function numericValue(schema: Schema, integer: boolean): SchemaValue {
  const step = numberOf(schema.multipleOf);
  if (step !== undefined && step <= 0) return fail("multipleOf");
  const lowest = lowestNumber(schema, step);
  const value = integer ? Math.ceil(lowest) : lowest;
  if (!isBelowMaximum(schema, value)) return fail("maximum");
  if (step !== undefined && value % step !== 0) return fail("multipleOf");
  return { value };
}

function arrayValue(schema: Schema, now: Date, depth: number): SchemaValue {
  if (schema.prefixItems !== undefined) return fail("prefixItems");
  const count = numberOf(schema.minItems) ?? 0;
  if (count === 0) return { value: [] };
  if (schema.uniqueItems === true && count > 1) return fail("uniqueItems");
  const items = schema.items;
  if (typeof items !== "object" || items === null) return fail("items");
  const one = valueOf(items, now, depth + 1);
  if ("keyword" in one) return one;
  return { value: Array.from({ length: count }, () => one.value) };
}

function objectValue(schema: Schema, now: Date, depth: number): SchemaValue {
  if (numberOf(schema.minProperties) !== undefined && schema.minProperties !== 0)
    return fail("minProperties");
  const properties = (schema.properties ?? {}) as Readonly<Record<string, unknown>>;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const made: Record<string, unknown> = {};
  for (const name of required) {
    const property = properties[name];
    if (typeof property !== "object" || property === null) return fail("required");
    const one = valueOf(property, now, depth + 1);
    if ("keyword" in one) return one;
    made[name] = one.value;
  }
  return { value: made };
}

function typedValue(type: string, schema: Schema, now: Date, depth: number): SchemaValue {
  switch (type) {
    case "string":
      return stringValue(schema, now);
    case "integer":
      return numericValue(schema, true);
    case "number":
      return numericValue(schema, false);
    case "boolean":
      return { value: false };
    case "null":
      return { value: null };
    case "array":
      return arrayValue(schema, now, depth);
    case "object":
      return objectValue(schema, now, depth);
    default:
      return fail("type");
  }
}

/** What the schema itself names as an answer: `default`, `examples[0]`, `const`, `enum[0]`. */
function namedValue(schema: Schema): { readonly value: unknown } | undefined {
  if (schema.default !== undefined) return { value: schema.default };
  if (Array.isArray(schema.examples) && schema.examples.length > 0)
    return { value: schema.examples[0] };
  if (schema.const !== undefined) return { value: schema.const };
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return { value: schema.enum[0] };
  return undefined;
}

/** The first variant of `oneOf` / `anyOf`, made in turn. */
function variantValue(
  variants: unknown,
  keyword: string,
  now: Date,
  depth: number,
): SchemaValue | undefined {
  if (!Array.isArray(variants) || variants.length === 0) return undefined;
  const first: unknown = variants[0];
  return typeof first === "object" && first !== null
    ? valueOf(first, now, depth + 1)
    : fail(keyword);
}

function valueOf(schema: Schema, now: Date, depth: number): SchemaValue {
  if (depth > MAX_DEPTH) return fail("depth");
  if (schema.$ref !== undefined) return fail("$ref");
  if (schema.not !== undefined) return fail("not");
  const named = namedValue(schema);
  if (named !== undefined) return named;
  if (schema.allOf !== undefined) return fail("allOf");
  const variant =
    variantValue(schema.oneOf, "oneOf", now, depth) ??
    variantValue(schema.anyOf, "anyOf", now, depth);
  if (variant !== undefined) return variant;
  const type = Array.isArray(schema.type) ? (schema.type as unknown[])[0] : schema.type;
  return typeof type === "string" ? typedValue(type, schema, now, depth) : fail("type");
}

/** The answer an MCP tool's `outputSchema` gives in a dry run, or the keyword it could not be made for. */
export function synthesizedFromJsonSchema(schema: unknown, now: Date): SchemaValue {
  return typeof schema === "object" && schema !== null ? valueOf(schema, now, 0) : fail("schema");
}
