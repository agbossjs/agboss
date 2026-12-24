/**
 * What of a server's `inputSchema` is checked before a call leaves (#1843): a schema that accepts everything the
 * server's own accepts. Left out is what could stop this process or be read differently over there: an expression
 * of the server never runs here (`pattern`, `patternProperties`), a `format` is no rule, `uniqueItems` compares every pair, and what the
 * rest of a schema leaves over (`unevaluated…`) depends on all of them. Only known keywords are kept, so nothing else can be referred to.
 */

type Json = Readonly<Record<string, unknown>>;

/** The keyword that every schema gets: `arguments-check.ts` counts a check's steps by it. */
export const STEP = "agboss-step";

/** Kept as they are: names and rules with no schema in them. */
const PLAIN = [
  ...["$schema", "$id", "$ref", "$anchor", "$dynamicRef", "$dynamicAnchor"],
  ...["type", "nullable", "enum", "const", "required", "dependentRequired"],
  ...["maximum", "exclusiveMaximum", "minimum", "exclusiveMinimum", "multipleOf"],
  ...["maxLength", "minLength", "maxItems", "minItems", "maxProperties", "minProperties"],
  ...["maxContains", "minContains"],
];

/** Hold one schema, or (`items` before 2020-12) a list of them. */
const ONE = ["items", "additionalItems", "additionalProperties", "propertyNames", "contains"];
/** Hold a list of schemas. */
const LISTS = ["allOf", "anyOf", "oneOf", "prefixItems"];
/** Hold schemas by name. */
const NAMED = ["properties", "dependentSchemas", "dependencies", "definitions", "$defs"];
/** Hold a condition, and what follows from it. */
const CONDITIONS = ["not", "if", "then", "else"];

/** What is checked less strictly than written, or is written elsewhere: under a `not`, that would refuse more. */
const LOOSE: ReadonlySet<string> = new Set([
  ...["pattern", "patternProperties", "format", "uniqueItems", "multipleOf"],
  ...["unevaluatedProperties", "unevaluatedItems", "$ref", "$dynamicRef"],
]);

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether anything in `value` is checked less strictly than written; a field that only has such a name counts too. */
const isLoose = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  Object.entries(value).some(([key, inner]) => LOOSE.has(key) || isLoose(inner));

const picked = (schema: Json, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(
    keys.filter((key) => Object.hasOwn(schema, key)).map((key) => [key, schema[key]]),
  );

/** `schema` without the rules that turn "accepts more" into "refuses more". */
function withoutLooseConditions(schema: Json): Record<string, unknown> {
  const kept = picked(schema, [...PLAIN, ...ONE, ...LISTS, ...NAMED, ...CONDITIONS]);
  const drop = (...keys: readonly string[]): void => {
    for (const key of keys) Reflect.deleteProperty(kept, key);
  };
  // which keys are additional is said by the expressions
  if (Object.hasOwn(schema, "patternProperties")) drop("additionalProperties");
  if (isLoose(schema.not)) drop("not");
  if (isLoose(schema.if)) drop("if", "then", "else");
  if (isLoose(schema.contains)) drop("maxContains");
  if (isLoose(schema.oneOf)) {
    // more than one may now match
    kept.allOf = [
      ...(Array.isArray(schema.allOf) ? (schema.allOf as unknown[]) : []),
      { anyOf: schema.oneOf },
    ];
    drop("oneOf");
  }
  return kept;
}

/** The part of `schema` that is checked. `refIsAlone`: before 2019-09, what stands beside a `$ref` is no rule. */
export function checkableOf(schema: unknown, refIsAlone: boolean): unknown {
  if (!isObject(schema)) return schema;
  const each = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map((one: unknown) => checkableOf(one, refIsAlone))
      : checkableOf(value, refIsAlone);
  const byName = (value: unknown): unknown =>
    isObject(value)
      ? Object.fromEntries(
          // a dependency may be a list of names
          Object.entries(value).map(([name, one]) => [
            name,
            Array.isArray(one) ? one : checkableOf(one, refIsAlone),
          ]),
        )
      : value;
  const isAlone = refIsAlone && typeof schema.$ref === "string";
  const kept = withoutLooseConditions(
    isAlone ? picked(schema, ["$schema", "$ref", "definitions", "$defs"]) : schema,
  );
  for (const key of [...ONE, ...LISTS, ...CONDITIONS])
    if (Object.hasOwn(kept, key)) kept[key] = each(kept[key]);
  for (const key of NAMED) if (Object.hasOwn(kept, key)) kept[key] = byName(kept[key]);
  return { ...kept, [STEP]: true };
}
