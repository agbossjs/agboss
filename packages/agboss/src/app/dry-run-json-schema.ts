/**
 * The answer of an MCP tool in a dry run (#1708, ADR-0046): a value made from the tool's own JSON
 * `outputSchema`, the same for the same schema (never random). In order: `default`, `examples[0]`,
 * `const`, `enum[0]`, else the smallest value of the type that still meets its limits (`minLength`,
 * `minimum`, `minItems`, `required`, …). A small fixed set of `format`s has constants, the dates from
 * the application's clock. Anything it cannot make with certainty is `{ keyword }`: the caller refuses
 * the run naming that keyword — a value that might not fit the schema is never given out.
 *
 * The schema is a remote server's word: a count (`minLength`, `minItems`, `minProperties`) is a
 * non-negative safe integer or the schema is refused, and the size of the value — what it renders as
 * JSON — is counted while it is made against the tool's `maxResultSize`: nothing is allocated before the
 * bound has been checked, however the counts nest.
 */

/** A value, or the keyword of the schema the value could not be made for. */
export type SchemaValue =
  { readonly value: unknown } | { readonly keyword: string; readonly isTooLarge?: true };

const MAX_DEPTH = 12;

/** What a value is made with: the clock's time, and the bytes of the bound still unspent. */
interface Making {
  readonly now: Date;
  left: number;
}

const FORMATS: Readonly<Record<string, (now: Date) => string>> = {
  "date-time": (now) => now.toISOString(),
  date: (now) => now.toISOString().slice(0, 10),
  uuid: () => "00000000-0000-4000-8000-000000000000",
  email: () => "user@example.invalid",
  uri: () => "https://example.invalid/",
};

/** The widest a rendered number or `false` is: counted for each, whatever it turns out to be. */
const SCALAR_BYTES = 24;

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

/** The keyword whose value would need more than the bound. */
const tooLarge = (keyword: string): SchemaValue => ({ keyword, isTooLarge: true });

const numberOf = (value: unknown): number | undefined =>
  typeof value === "number" ? value : undefined;

/** A count keyword: absent → 0, a non-negative safe integer → itself, else `undefined` (refused). */
function countOf(value: unknown): number | undefined {
  if (value === undefined) return 0;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Spends `bytes` of the bound; `false` when they are not there (nothing was spent). */
function spent(making: Making, bytes: number): boolean {
  if (!(bytes <= making.left)) return false;
  making.left -= bytes;
  return true;
}

/** The text of a `format` the dry run has a constant for. */
function formatValue(format: string, making: Making): SchemaValue {
  const make = Object.hasOwn(FORMATS, format) ? FORMATS[format] : undefined;
  if (make === undefined) return fail("format");
  const value = make(making.now);
  return spent(making, value.length + 2) ? { value } : tooLarge("format");
}

/** `minLength` and `maxLength` as counts: the keyword that is none, or that no text can meet. */
function badLength(schema: Schema, min: number | undefined): string | undefined {
  if (min === undefined) return "minLength";
  if (schema.maxLength === undefined) return undefined;
  const max = countOf(schema.maxLength);
  return max === undefined || max < min ? "maxLength" : undefined;
}

function stringValue(schema: Schema, making: Making): SchemaValue {
  if (typeof schema.format === "string") return formatValue(schema.format, making);
  if (schema.pattern !== undefined) return fail("pattern");
  const min = countOf(schema.minLength);
  const bad = badLength(schema, min);
  if (bad !== undefined || min === undefined) return fail(bad ?? "minLength");
  // checked before it is made: a `minLength` of a billion allocates nothing
  return spent(making, min + 2) ? { value: "a".repeat(min) } : tooLarge("minLength");
}

/** The smallest number at or above the lower bounds, a multiple of `multipleOf`. */
function lowestNumber(schema: Schema, step: number | undefined): number {
  const min = Math.max(numberOf(schema.minimum) ?? 0, 0);
  const exclusiveMin = numberOf(schema.exclusiveMinimum);
  const lower =
    exclusiveMin !== undefined && min <= exclusiveMin ? Math.floor(exclusiveMin) + 1 : min;
  return step === undefined ? lower : Math.ceil(lower / step) * step;
}

function isBelowMaximum(schema: Schema, value: number): boolean {
  const max = numberOf(schema.maximum);
  const exclusiveMax = numberOf(schema.exclusiveMaximum);
  return (
    (max === undefined || value <= max) && (exclusiveMax === undefined || value < exclusiveMax)
  );
}

function numericValue(schema: Schema, integer: boolean, making: Making): SchemaValue {
  const step = numberOf(schema.multipleOf);
  if (step !== undefined && step <= 0) return fail("multipleOf");
  const lowest = lowestNumber(schema, step);
  const value = integer ? Math.ceil(lowest) : lowest;
  if (!isBelowMaximum(schema, value)) return fail("maximum");
  if (step !== undefined && value % step !== 0) return fail("multipleOf");
  return spent(making, SCALAR_BYTES) ? { value } : tooLarge("minimum");
}

/** `count` copies of the first item, the cost of the others counted before any is made. */
function repeatedItems(items: unknown, count: number, making: Making, depth: number): SchemaValue {
  if (typeof items !== "object" || items === null) return fail("items");
  const before = making.left;
  const one = valueOf(items, making, depth + 1);
  if ("keyword" in one) return one;
  // the other items cost what the first did, and a comma each
  const each = before - making.left + 1;
  if (!spent(making, (count - 1) * each + 1)) return tooLarge("minItems");
  return { value: Array.from({ length: count }, () => one.value) };
}

function arrayValue(schema: Schema, making: Making, depth: number): SchemaValue {
  if (schema.prefixItems !== undefined) return fail("prefixItems");
  const count = countOf(schema.minItems);
  if (count === undefined) return fail("minItems");
  if (!spent(making, 2)) return tooLarge("minItems");
  if (count === 0) return { value: [] };
  if (schema.uniqueItems === true && count > 1) return fail("uniqueItems");
  return repeatedItems(schema.items, count, making, depth);
}

function objectValue(schema: Schema, making: Making, depth: number): SchemaValue {
  if (countOf(schema.minProperties) !== 0) return fail("minProperties");
  const properties = (schema.properties ?? {}) as Readonly<Record<string, unknown>>;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  if (!spent(making, 2)) return tooLarge("required");
  const made: Record<string, unknown> = {};
  for (const name of required) {
    const property = properties[name];
    if (typeof property !== "object" || property === null) return fail("required");
    if (!spent(making, name.length + 4)) return tooLarge("required");
    const one = valueOf(property, making, depth + 1);
    if ("keyword" in one) return one;
    made[name] = one.value;
  }
  return { value: made };
}

function typedValue(type: string, schema: Schema, making: Making, depth: number): SchemaValue {
  switch (type) {
    case "string":
      return stringValue(schema, making);
    case "integer":
      return numericValue(schema, true, making);
    case "number":
      return numericValue(schema, false, making);
    case "boolean":
      return spent(making, SCALAR_BYTES) ? { value: false } : tooLarge("type");
    case "null":
      return spent(making, SCALAR_BYTES) ? { value: null } : tooLarge("type");
    case "array":
      return arrayValue(schema, making, depth);
    case "object":
      return objectValue(schema, making, depth);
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

/** What the schema names is as large as its own text: counted all the same. */
function countedNamed(named: { readonly value: unknown }, making: Making): SchemaValue {
  return spent(making, JSON.stringify(named.value).length) ? named : tooLarge("default");
}

/** The first variant of `oneOf` / `anyOf`, made in turn. */
function variantValue(
  variants: unknown,
  keyword: string,
  making: Making,
  depth: number,
): SchemaValue | undefined {
  if (!Array.isArray(variants) || variants.length === 0) return undefined;
  const first: unknown = variants[0];
  return typeof first === "object" && first !== null
    ? valueOf(first, making, depth + 1)
    : fail(keyword);
}

function valueOf(schema: Schema, making: Making, depth: number): SchemaValue {
  if (depth > MAX_DEPTH) return fail("depth");
  if (schema.$ref !== undefined) return fail("$ref");
  if (schema.not !== undefined) return fail("not");
  const named = namedValue(schema);
  if (named !== undefined) return countedNamed(named, making);
  if (schema.allOf !== undefined) return fail("allOf");
  const variant =
    variantValue(schema.oneOf, "oneOf", making, depth) ??
    variantValue(schema.anyOf, "anyOf", making, depth);
  if (variant !== undefined) return variant;
  const type = Array.isArray(schema.type) ? (schema.type as unknown[])[0] : schema.type;
  return typeof type === "string" ? typedValue(type, schema, making, depth) : fail("type");
}

/**
 * The answer an MCP tool's `outputSchema` gives in a dry run, or the keyword it could not be made for: `now` is the
 * application's clock, `maxBytes` the tool's `maxResultSize` — a value that would render larger is never made.
 */
export function synthesizedFromJsonSchema(
  schema: unknown,
  now: Date,
  maxBytes: number,
): SchemaValue {
  return typeof schema === "object" && schema !== null
    ? valueOf(schema, { now, left: maxBytes }, 0)
    : fail("schema");
}
