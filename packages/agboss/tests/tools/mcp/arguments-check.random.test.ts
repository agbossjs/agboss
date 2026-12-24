/**
 * #1843: random schemas and arguments, judged by the check and by a small reading of the specification written for
 * this test: what the specification allows is never refused, whatever a new version of the library does.
 */
import { describe, expect, it } from "vitest";
import { argumentsCheckOf } from "../../../src/tools/mcp/arguments-check.js";
import { McpArgumentsRefused } from "../../../src/tools/mcp/call-failure.js";

type Fields = Readonly<Record<string, unknown>>;
interface Place {
  readonly schema: Fields;
  readonly isModern: boolean;
  readonly allows: (schema: unknown, value: unknown) => boolean;
}
type Rule = (rule: unknown, value: unknown, place: Place) => boolean;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Every number here has at most two decimals. */
const cents = (value: number) => Math.round(value * 100);
const typesOf = (value: unknown): readonly string[] => {
  if (value === null) return ["null"];
  if (Array.isArray(value)) return ["array"];
  return Number.isInteger(value) ? ["number", "integer"] : [typeof value];
};

const ofNumber =
  (holds: (rule: number, value: number) => boolean): Rule =>
  (rule, value) =>
    typeof value !== "number" || holds(rule as number, value);
const ofText =
  (holds: (rule: unknown, value: string) => boolean): Rule =>
  (rule, value) =>
    typeof value !== "string" || holds(rule, value);
const ofList =
  (holds: (rule: unknown, value: readonly unknown[], place: Place) => boolean): Rule =>
  (rule, value, place) =>
    !Array.isArray(value) || holds(rule, value, place);
const ofFields =
  (holds: (rule: unknown, value: Fields, place: Place) => boolean): Rule =>
  (rule, value, place) =>
    !isFields(value) || holds(rule, value, place);

const isKnown = (name: string, { schema }: Place) =>
  Object.hasOwn(schema.properties ?? {}, name) ||
  Object.keys(schema.patternProperties ?? {}).some((of) => new RegExp(of, "u").test(name));
const dependent = ofFields((rule, value, { allows }) =>
  Object.entries(rule as Fields).every(
    ([name, needs]) =>
      !Object.hasOwn(value, name) ||
      (Array.isArray(needs)
        ? needs.every((other) => Object.hasOwn(value, String(other)))
        : allows(needs, value)),
  ),
);

/** The keywords of every dialect. */
const COMMON: Readonly<Record<string, Rule>> = {
  type: (rule, value) => typesOf(value).some((type) => [rule].flat().includes(type)),
  const: isSame,
  enum: (rule, value) => (rule as readonly unknown[]).some((one) => isSame(one, value)),
  minimum: ofNumber((rule, value) => value >= rule),
  exclusiveMaximum: ofNumber((rule, value) => value < rule),
  multipleOf: ofNumber((rule, value) => cents(value) % cents(rule) === 0),
  maxLength: ofText((rule, value) => value.length <= Number(rule)),
  pattern: ofText((rule, value) => new RegExp(String(rule), "u").test(value)),
  maxItems: ofList((rule, value) => value.length <= Number(rule)),
  uniqueItems: ofList(
    (_rule, value) => new Set(value.map((one) => JSON.stringify(one))).size === value.length,
  ),
  minProperties: ofFields((rule, value) => Object.keys(value).length >= Number(rule)),
  required: ofFields((rule, value) =>
    (rule as readonly string[]).every((name) => Object.hasOwn(value, name)),
  ),
  properties: ofFields((rule, value, { allows }) =>
    Object.entries(rule as Fields).every(
      ([name, schema]) => !Object.hasOwn(value, name) || allows(schema, value[name]),
    ),
  ),
  patternProperties: ofFields((rule, value, { allows }) =>
    Object.entries(rule as Fields).every(([of, schema]) =>
      Object.entries(value).every(
        ([name, one]) => !new RegExp(of, "u").test(name) || allows(schema, one),
      ),
    ),
  ),
  additionalProperties: ofFields((rule, value, place) =>
    Object.entries(value).every(([name, one]) => isKnown(name, place) || place.allows(rule, one)),
  ),
  propertyNames: ofFields((rule, value, { allows }) =>
    Object.keys(value).every((name) => allows(rule, name)),
  ),
  contains: ofList((rule, value, { schema, isModern, allows }) => {
    const found = value.filter((one) => allows(rule, one)).length;
    const most = isModern ? Number(schema.maxContains ?? Infinity) : Infinity;
    return found >= 1 && found <= most;
  }),
  not: (rule, value, { allows }) => !allows(rule, value),
  allOf: (rule, value, { allows }) =>
    (rule as readonly unknown[]).every((one) => allows(one, value)),
  anyOf: (rule, value, { allows }) =>
    (rule as readonly unknown[]).some((one) => allows(one, value)),
  oneOf: (rule, value, { allows }) =>
    (rule as readonly unknown[]).filter((one) => allows(one, value)).length === 1,
};
const CONDITION: Readonly<Record<string, Rule>> = {
  if: (rule, value, { schema, allows }) =>
    allows((allows(rule, value) ? schema.then : schema.else) ?? true, value),
};
const items = (from: string, rest: string): Rule =>
  ofList((rule, value, { schema, allows }) => {
    const first = schema[from];
    const heads: readonly unknown[] = Array.isArray(first) ? first : [];
    const others = Array.isArray(rule) ? schema[rest] : rule;
    return value.every((one, index) =>
      allows(index < heads.length ? heads[index] : (others ?? true), one),
    );
  });
const OLD = { ...COMMON, items: items("items", "additionalItems"), dependencies: dependent };
const MODERN = {
  ...COMMON,
  ...CONDITION,
  items: items("prefixItems", "items"),
  dependentSchemas: dependent,
  dependentRequired: dependent,
};

const DIALECTS = [
  { name: "2020-12", $schema: "https://json-schema.org/draft/2020-12/schema", rules: MODERN },
  {
    name: "draft-07",
    $schema: "http://json-schema.org/draft-07/schema#",
    rules: { ...OLD, ...CONDITION },
  },
  { name: "draft-06", $schema: "http://json-schema.org/draft-06/schema#", rules: OLD },
] as const;
type Dialect = (typeof DIALECTS)[number];

/** What the specification says of `value`. */
function isAllowed(root: Fields, dialect: Dialect, value: unknown): boolean {
  const isModern = dialect.rules === MODERN;
  const rules: Readonly<Record<string, Rule>> = dialect.rules;
  const named = (reference: unknown) =>
    (root.$defs as Fields)[String(reference).replace(/^#(?:\/\$defs\/)?/u, "")];
  const allows = (schema: unknown, one: unknown): boolean => {
    if (!isFields(schema)) return schema !== false;
    if (schema.$ref !== undefined && !allows(named(schema.$ref), one)) return false;
    if (schema.$ref !== undefined && !isModern) return true;
    if (isModern && schema.$dynamicRef !== undefined && !allows(named(schema.$dynamicRef), one))
      return false;
    return Object.entries(schema).every(
      ([keyword, rule]) => rules[keyword]?.(rule, one, { schema, isModern, allows }) ?? true,
    );
  };
  return allows(root, value);
}

/** Schemas and arguments that are the same in every run. */
function randomOf(seed: number, isModern: boolean) {
  let state = seed;
  const below = (most: number): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state % most;
  };
  const pick = <T>(first: T, ...more: readonly T[]): T => more[below(more.length + 1)] ?? first;
  const some = <T>(of: () => T): T[] => Array.from({ length: 1 + below(2) }, of);
  const byName = (of: () => unknown): Fields =>
    Object.fromEntries(["a", "b", "xa"].filter(() => below(5) < 3).map((name) => [name, of()]));
  const plain = (): unknown =>
    pick<() => unknown>(
      () => null,
      () => below(5),
      () => below(9) / 2,
      () => below(100_000_000_000) / 100,
      () => pick("", "a", "b", "xab"),
      () => below(2) === 0,
    )();
  const value = (depth: number): unknown =>
    depth === 0 || below(2) === 0
      ? plain()
      : pick<() => unknown>(
          () => Array.from({ length: below(4) }, () => value(depth - 1)),
          () => byName(() => value(depth - 1)),
        )();
  const type = () => pick("string", "number", "integer", "object", "array", "null", "boolean");
  const leaf = (): Fields =>
    pick<() => Fields>(
      () => ({ type: type() }),
      () => ({ type: type(), nullable: true }),
      () => ({ const: plain() }),
      () => ({ enum: [plain(), plain()] }),
      () => ({ minimum: below(4) }),
      () => ({ exclusiveMaximum: below(4) }),
      () => ({ multipleOf: pick(2, 0.01) }),
      () => ({ maxLength: below(3) }),
      () => ({ pattern: pick("^a", "b$") }),
      () => ({ maxItems: below(3) }),
      () => ({ uniqueItems: true }),
      () => ({ minProperties: below(3) }),
      () => ({ required: [pick("a", "b")] }),
    )();
  const deep = (depth: number): Fields => {
    const inner = () => schema(depth - 1);
    return pick<() => Fields>(
      () => ({ properties: byName(inner) }),
      () => ({ properties: byName(inner), additionalProperties: inner() }),
      () => ({ patternProperties: { "^x": inner() }, additionalProperties: inner() }),
      () => ({ propertyNames: inner() }),
      () => ({ contains: inner(), maxContains: 1 }),
      () => ({ not: inner() }),
      () => ({ allOf: some(inner) }),
      () => ({ anyOf: some(inner) }),
      () => ({ oneOf: [inner(), inner()] }),
      () => ({ if: inner(), then: inner(), else: inner() }),
      () => ({ dependencies: { a: pick<() => unknown>(() => ["b"], inner)() } }),
      () => ({ dependentSchemas: { a: inner() }, dependentRequired: { b: ["a"] } }),
      () =>
        isModern
          ? { prefixItems: some(inner), items: inner() }
          : { items: some(inner), additionalItems: inner() },
      () => ({ items: inner() }),
      () => ({ $ref: "#/$defs/p", ...leaf() }),
      () => ({ $dynamicRef: "#q" }),
    )();
  };
  const schema = (depth: number): unknown => {
    if (below(16) === 0) return below(2) === 0;
    return depth === 0
      ? leaf()
      : { ...leaf(), ...deep(depth), ...(below(2) === 0 ? deep(depth) : {}) };
  };
  return {
    schema: () => ({
      ...deep(3),
      ...deep(3),
      $defs: { p: leaf(), q: { $anchor: "q", ...leaf() } },
    }),
    args: () => byName(() => value(2)),
  };
}

describe("#1843: what the specification allows is never refused", () => {
  it.each(DIALECTS)("$name", (dialect) => {
    const random = randomOf(7, dialect.rules === MODERN);
    const seen = { allowed: 0, refused: 0 };
    const wrong: unknown[] = [];
    for (let round = 0; round < 200; round += 1) {
      const inputSchema = { ...random.schema(), $schema: dialect.$schema };
      const check = argumentsCheckOf("bank", [{ name: "pay", inputSchema }], undefined);
      for (const args of [random.args(), random.args(), random.args(), random.args()]) {
        const isRight = isAllowed(inputSchema, dialect, args);
        if (isRight) seen.allowed += 1;
        try {
          check("pay", args);
        } catch (error) {
          expect(error).toBeInstanceOf(McpArgumentsRefused);
          seen.refused += 1;
          if (isRight) wrong.push({ inputSchema, args });
        }
      }
    }

    expect(wrong).toEqual([]);
    // both answers are given often, so the comparison is not empty
    expect(seen.allowed).toBeGreaterThan(100);
    expect(seen.refused).toBeGreaterThan(100);
  });
});
