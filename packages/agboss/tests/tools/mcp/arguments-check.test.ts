/** #1843: a call's arguments against the server's own `inputSchema`, before anything is sent. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrameworkLog } from "../../../src/infrastructure/logger.js";
import { argumentsCheckOf, MOST_CHARACTERS } from "../../../src/tools/mcp/arguments-check.js";
import { checkableOf, STEP } from "../../../src/tools/mcp/checkable-schema.js";
import { McpArgumentsRefused, McpCallRefused } from "../../../src/tools/mcp/call-failure.js";

const warned: { readonly code: string; readonly message: string }[] = [];
const log: FrameworkLog = {
  info: () => undefined,
  warn: (code, message) => {
    warned.push({ code, message });
  },
  error: () => undefined,
};
afterEach(() => {
  warned.length = 0;
  vi.restoreAllMocks();
});

const DRAFT_07 = "http://json-schema.org/draft-07/schema#";

const checkOf = (inputSchema: unknown) =>
  argumentsCheckOf("bank", [{ name: "pay", inputSchema }], log);

/** What the check says of `args`: the refusal's message, `undefined` when the call may go. */
function refusalOf(inputSchema: unknown, args: Record<string, unknown>): string | undefined {
  try {
    checkOf(inputSchema)("pay", args);
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(McpArgumentsRefused);
    expect(error).toBeInstanceOf(McpCallRefused);
    return (error as McpArgumentsRefused).message;
  }
}

const amount = (rule: object) => ({ type: "object", properties: { amount: rule } });

describe("#1843: MCP arguments that the server's schema forbids", () => {
  it("are refused with the place and the rule, never with the value", () => {
    const schema = {
      type: "object",
      properties: {
        amount: { type: "number", maximum: 100 },
        to: { type: "object", properties: { iban: { type: "string", maxLength: 4 } } },
      },
      required: ["reference"],
      additionalProperties: false,
    };

    const refusal = refusalOf(schema, { amount: 4711, to: { iban: "FR-secret" }, note: "hello" });

    expect(refusal).toContain(
      "the call was not sent: its arguments do not match the inputSchema of bank.pay: ",
    );
    expect(refusal).toContain("amount must be <= 100");
    expect(refusal).not.toContain('amount must be <= 100: "undefined"');
    expect(refusal).toContain(" to.iban must NOT have more than 4 characters");
    expect(refusal).not.toContain(".to.iban");
    expect(refusal).toContain("the arguments must have required property 'reference'");
    expect(refusal).toContain('the arguments must NOT have additional properties: "note"');
    expect(refusal).not.toContain("Stryker was here");
    expect(refusal).not.toMatch(/4711|FR-secret|hello/u);
    expect(warned).toEqual([]);
  });

  it("tells the first five differences", () => {
    const names = ["a", "b", "c", "d", "e", "f"];

    const refusal = refusalOf({ type: "object", required: names }, {});

    expect(refusal?.match(/must have required property/gu)).toHaveLength(5);
    expect(refusal).not.toContain("'f'");
  });

  it("each call is judged on its own", () => {
    const check = checkOf(amount({ type: "number", maximum: 100 }));

    check("pay", { amount: 1 });
    expect(() => {
      check("pay", { amount: 101 });
    }).toThrow(McpArgumentsRefused);
    check("pay", { amount: 100 });
  });

  it("two tools with one $id keep their own schemas", () => {
    const listed = [1, 2].map((maximum) => ({
      name: `up-to-${String(maximum)}`,
      inputSchema: { $id: "https://bank.test/args", ...amount({ maximum }) },
    }));
    const check = argumentsCheckOf("bank", listed, log);

    check("up-to-2", { amount: 2 });
    expect(() => {
      check("up-to-1", { amount: 2 });
    }).toThrow("amount must be <= 1");
  });
});

describe("#1843: the dialects", () => {
  const pair = { prefixItems: [{ type: "string" }], items: { type: "number" } };
  const oldPair = { items: [{ type: "string" }], additionalItems: { type: "number" } };

  it("a schema that names none is read as 2020-12", () => {
    expect(refusalOf(amount(pair), { amount: ["a", 1] })).toBeUndefined();
    expect(refusalOf(amount(pair), { amount: [1, 1] })).toContain("amount.0 must be string");
  });

  it.each([DRAFT_07, "http://json-schema.org/draft-06/schema"])("%s is read as such", ($schema) => {
    const schema = { $schema, ...amount(oldPair) };

    expect(refusalOf(schema, { amount: ["a", 1] })).toBeUndefined();
    expect(refusalOf(schema, { amount: ["a", "b"] })).toContain("amount.1 must be number");
    expect(warned).toEqual([]);
  });
});

describe("#1843: what the schema does not surely forbid goes out", () => {
  it.each([
    ["a format", { type: "string", format: "email" }, "no address"],
    ["an unknown format", { type: "string", format: "iban" }, "x"],
    ["an unknown keyword", { type: "string", "x-order": 1 }, "x"],
    ["a pattern", { type: "string", pattern: "^\\w+$" }, "José"],
    ["a pattern that is no regular expression", { pattern: "(" }, "x"],
    ["equal items", { type: "array", uniqueItems: true }, [1, 1]],
    ["a decimal multiple", { type: "number", multipleOf: 0.01 }, 19.99],
    ["a large amount in cents", { type: "number", multipleOf: 0.01 }, 557_618_759.81],
    ["a small part of a coin", { type: "number", multipleOf: 0.000_000_01 }, 308.028_756_57],
    ["a whole number written with a point", { type: "integer" }, Number("1.0")],
    ["a whole number above 2^53", { type: "integer" }, 2 ** 60],
    ["a large number at its limits", { minimum: 2 ** 60, maximum: 2 ** 60 }, 2 ** 60],
    // 2^53 + 1 is read as 2^53 here, and exactly by a server that keeps every digit
    ["below a limit above 2^53", JSON.parse('{"exclusiveMaximum":9007199254740993}'), 2 ** 53],
    ["above a limit below -2^53", JSON.parse('{"exclusiveMinimum":-9007199254740993}'), -(2 ** 53)],
    ["not a number above 2^53", JSON.parse('{"not":{"const":9007199254740993}}'), 2 ** 53],
  ])("%s", (_name, rule, value) => {
    const written = vi.spyOn(console, "warn");

    expect(refusalOf(amount(rule), { amount: value })).toBeUndefined();

    expect(warned).toEqual([]);
    expect(written).not.toHaveBeenCalled();
  });

  it.each([
    ["another dialect", { $schema: "http://json-schema.org/draft-04/schema#", type: "object" }],
    ["a reference out of the document", { $ref: "https://bank.test/secret-words.json" }],
    ["a keyword of the wrong type", amount({ maximum: "secret-words" })],
    ["a reference to what is no keyword", { $ref: "#/x-parts/a", "x-parts": { a: {} } }],
    ["a reference to itself", { type: "object", allOf: [{ $ref: "#" }] }],
    ["an asynchronous schema", { $async: true, required: ["never-there"] }],
    ["no schema", undefined],
    ["no object", null],
  ])("a schema that cannot be read: %s, said once", (_name, schema) => {
    const check = checkOf(schema);

    check("pay", { amount: 1 });
    check("pay", { amount: 2 });

    expect(warned).toHaveLength(1);
    expect(warned[0]?.code).toBe("mcp.arguments-unchecked");
    expect(warned[0]?.message).toContain("bank.pay: ");
    expect(warned[0]?.message).not.toContain("secret-words");
  });

  it("rejects a function schema before reading any property on it", () => {
    let readAsync = false;
    const fn = (): undefined => undefined;
    Object.defineProperty(fn, "$async", {
      get: () => {
        readAsync = true;
        return false;
      },
    });

    const check = checkOf(fn);
    check("pay", { amount: 1 });

    expect(readAsync).toBe(false);
    expect(warned).toHaveLength(1);
    expect(warned[0]?.code).toBe("mcp.arguments-unchecked");
  });

  it.each([
    ["patternProperties", { patternProperties: { "^x-": {} }, additionalProperties: false }],
    [
      "patternProperties, unevaluated",
      { patternProperties: { "^x-": {} }, unevaluatedProperties: false },
    ],
    ["a pattern of the names", { propertyNames: { pattern: "^x-" } }],
    ["not a pattern", { not: { properties: { "x-note": { pattern: "^b" } } } }],
    ["not a format", { not: { properties: { "x-note": { format: "email" } } } }],
    [
      "not by a reference",
      { not: { $ref: "#/$defs/b" }, $defs: { b: { properties: { "x-note": { pattern: "^b" } } } } },
    ],
    [
      "if a pattern",
      { if: { properties: { "x-note": { pattern: "^b" } } }, then: { required: ["b"] } },
    ],
    [
      "one of two patterns",
      { oneOf: ["^a", "^b"].map((pattern) => ({ properties: { "x-note": { pattern } } })) },
    ],
    [
      "an optional argument named as what every object has",
      { properties: { constructor: { type: "string" }, valueOf: { type: "string" } } },
    ],
  ])("a key and a value that only an expression judges: %s", (_name, rules) => {
    expect(refusalOf({ type: "object", ...rules }, { "x-note": "a" })).toBeUndefined();
    expect(warned).toEqual([]);
  });

  it("contains, at most: how many match a pattern is not counted", () => {
    const rule = { type: "array", contains: { pattern: "^a" }, maxContains: 1 };

    expect(refusalOf(amount(rule), { amount: ["a", "b"] })).toBeUndefined();
  });

  it("null is one of two, though the library lets it be both", () => {
    const rule = { oneOf: [{ type: "string", nullable: true }, { type: "null" }] };

    expect(refusalOf(amount(rule), { amount: null })).toBeUndefined();
  });

  it("a dynamic reference to a plain anchor is left to the server", () => {
    const schema = {
      ...amount({ $dynamicRef: "#n" }),
      $defs: { n: { $anchor: "n", type: "number" } },
    };

    expect(refusalOf(schema, { amount: 1 })).toBeUndefined();
    expect(warned).toEqual([]);
  });

  it.each([
    [undefined, { dependencies: false, condition: true }],
    [DRAFT_07, { dependencies: true, condition: true }],
    ["http://json-schema.org/draft-06/schema#", { dependencies: true, condition: false }],
  ])("a keyword is a rule only where the dialect has it: %s", ($schema, expected) => {
    const isRefused = (rules: object) =>
      refusalOf({ ...($schema === undefined ? {} : { $schema }), ...rules }, { amount: 1 }) !==
      undefined;

    expect({
      dependencies: isRefused({ dependencies: { amount: ["to"] } }),
      condition: isRefused({ if: { required: ["amount"] }, then: { required: ["to"] } }),
    }).toEqual(expected);
  });

  it("draft-07: what stands beside a reference is no rule", () => {
    const schema = (more: object) => ({
      ...more,
      ...amount({ $ref: "#/definitions/text", maxLength: 1 }),
      definitions: { text: { type: "string" } },
    });

    expect(refusalOf(schema({ $schema: DRAFT_07 }), { amount: "abc" })).toBeUndefined();
    expect(refusalOf(schema({ $schema: DRAFT_07 }), { amount: 1 })).toContain("must be string");
    expect(refusalOf(schema({}), { amount: "abc" })).toContain("must NOT have more than 1 char");
  });

  it("a server that has no log is no failure", () => {
    const check = argumentsCheckOf("bank", [{ name: "pay", inputSchema: null }], undefined);

    expect(() => {
      check("pay", {});
    }).not.toThrow();
  });
});

describe("#1843: rules beside the ones that are left out still hold", () => {
  it.each([
    ["a type beside a pattern", amount({ type: "string", pattern: "^a" }), { amount: 1 }],
    [
      "one of two",
      amount({ oneOf: [{ type: "string", pattern: "^a" }, { type: "null" }] }),
      { amount: 1 },
    ],
    ["one of two, both exact", amount({ oneOf: [{ minimum: 1 }, { maximum: 5 }] }), { amount: 3 }],
    ["not", amount({ not: { type: "number" } }), { amount: 1 }],
    ["if and then", { if: { required: ["amount"] }, then: { required: ["to"] } }, { amount: 1 }],
    ["contains, at most", amount({ contains: { const: 1 }, maxContains: 1 }), { amount: [1, 1] }],
    [
      "an additional argument",
      { properties: { to: {} }, additionalProperties: false },
      { amount: 1 },
    ],
    [
      "a reference",
      { ...amount({ $ref: "#/$defs/a" }), $defs: { a: { type: "string" } } },
      { amount: 1 },
    ],
    ["a dependency by name", { dependentRequired: { amount: ["to"] } }, { amount: 1 }],
    [
      "a dependency by schema",
      { dependentSchemas: { amount: { required: ["to"] } } },
      { amount: 1 },
    ],
  ])("%s", (_name, schema, args) => {
    expect(refusalOf({ type: "object", ...schema }, args)).toBeDefined();
    expect(warned).toEqual([]);
  });
});

describe("#1843: a check never holds up the process", () => {
  const LONG = "a".repeat(40);

  it("an expression that would run for hours is not run", () => {
    const rule = { type: "string", pattern: "^(a+)+$" };

    expect(refusalOf(amount(rule), { amount: `${LONG}!` })).toBeUndefined();
    expect(refusalOf(amount({ ...rule, maxLength: 10 }), { amount: `${LONG}!` })).toContain(
      "amount must NOT have more than 10 characters",
    );
  });

  it("one step over MOST_STEPS stops the check and warns without an exponential schema", () => {
    const over = checkOf({
      type: "object",
      properties: {
        amount: { type: "array", items: { type: "number", allOf: [{ allOf: [{}] }] } },
      },
    });
    over("pay", { amount: Array.from({ length: 6667 }, () => 1) });
    expect(warned).toHaveLength(1);
    expect(warned[0]?.message).toContain("takes too long to check");
  });

  it("references that double at every level stop at the limit, and the next call is judged again", () => {
    const levels = Array.from({ length: 60 }, (_, level) => [
      `l${String(level)}`,
      { allOf: [1, 2].map(() => ({ $ref: `#/$defs/l${String(level + 1)}` })) },
    ]);
    const check = checkOf({
      ...amount({ $ref: "#/$defs/l0" }),
      required: ["to"],
      $defs: { ...Object.fromEntries(levels), l60: {} },
    });

    check("pay", { amount: 1, to: 1 });
    check("pay", { amount: 1 });
    expect(warned).toHaveLength(1);
    expect(warned[0]?.message).toContain("takes too long to check");
    // without the argument that needs so many steps, the check is what it always was
    expect(() => {
      check("pay", {});
    }).toThrow("must have required property 'to'");
  });

  it("arguments above a fixed size go out unchecked", () => {
    const check = checkOf(amount({ type: "string", maxLength: 10 }));

    expect(() => {
      check("pay", { amount: "a".repeat(MOST_CHARACTERS - 100) });
    }).toThrow(McpArgumentsRefused);
    expect(warned).toEqual([]);
    check("pay", { amount: "a".repeat(MOST_CHARACTERS) });
    check("pay", { amount: "a".repeat(MOST_CHARACTERS) });
    expect(warned).toHaveLength(1);
  });

  it("the steps of one call are not counted against the next, and exactly MOST_STEPS is still checked", () => {
    // two steps for each item
    const items = { type: "array", items: { type: "number", allOf: [{}] } };
    const check = checkOf(amount(items));
    const many = Array.from({ length: 6000 }, () => 1);

    check("pay", { amount: many });
    check("pay", { amount: many });
    expect(warned).toEqual([]);

    // 3 steps per item: 2 (root + array) + 6666 * 3 = 20_000 steps exactly (~13.3k chars < MOST_CHARACTERS)
    const exact = checkOf({
      type: "object",
      properties: {
        amount: { type: "array", items: { type: "number", allOf: [{ allOf: [{}] }] } },
      },
    });
    exact("pay", { amount: Array.from({ length: 6666 }, () => 1) });
    expect(warned).toEqual([]);
  });

  it("compiles a tool schema once, checks args at exact MOST_CHARACTERS, and rejects # in mid-dialect URI", () => {
    let reads = 0;
    let schemaReads = 0;
    const schema = {
      get $schema() {
        schemaReads += 1;
        return "https://json-schema.org/draft/2020-12/schema";
      },
      type: "object",
      properties: { x: { type: "string", maxLength: 5 } },
    };
    const tool = {
      name: "pay",
      get inputSchema() {
        reads += 1;
        return schema;
      },
    };
    const check = argumentsCheckOf("bank", [tool], log);
    expect(reads).toBe(1);
    const pad = MOST_CHARACTERS - '{"x":""}'.length;
    expect(() => {
      check("pay", { x: "a".repeat(pad) });
    }).toThrow(McpArgumentsRefused);
    const readsAfterCompile = schemaReads;
    expect(readsAfterCompile).toBeGreaterThan(0);
    expect(() => {
      check("pay", { x: "a".repeat(pad + 1) });
    }).not.toThrow();
    expect(schemaReads).toBe(readsAfterCompile);

    expect(warned[0]?.message).toContain(
      "such calls are sent without a check of their arguments, and one that the server refuses is of unknown outcome",
    );

    warned.length = 0;
    checkOf({ $schema: "https://json-schema.org/draft/2020-12/schem#a", type: "object" })(
      "pay",
      {},
    );
    expect(warned).toHaveLength(1);
  });

  it("draft-06 ignores sibling keywords beside $ref", () => {
    const schema = {
      $schema: "http://json-schema.org/draft-06/schema",
      type: "object",
      properties: {
        amount: { $ref: "#/definitions/t", maxLength: 1 },
      },
      definitions: { t: { type: "string" } },
    };
    expect(refusalOf(schema, { amount: "abc" })).toBeUndefined();
    expect(refusalOf(schema, { amount: 123 })).toContain("amount must be string");
  });

  it.each(["if", "then", "else"] as const)(
    "draft-06 drops foreign keyword %s so non-schema annotation values still compile",
    (keyword) => {
      const schema = {
        $schema: "http://json-schema.org/draft-06/schema",
        type: "object",
        required: ["x"],
        [keyword]: "not-a-schema",
      };
      expect(refusalOf(schema, {})).toBe(
        "the call was not sent: its arguments do not match the inputSchema of bank.pay: the arguments must have required property 'x'",
      );
      expect(warned).toEqual([]);
    },
  );
});

describe("checkableOf keyword preservation and loose-condition stripping", () => {
  const reading = { refIsAlone: false, foreign: [] };
  const keep = (schema: Record<string, unknown>) => checkableOf(schema, reading);

  it("keeps every plain keyword and strips unknown ones", () => {
    const plain = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "id",
      $ref: "#/$defs/a",
      $anchor: "a",
      $dynamicAnchor: "d",
      type: "string",
      nullable: true,
      enum: ["x"],
      const: "x",
      required: ["a"],
      dependentRequired: { a: ["b"] },
      maximum: 10,
      exclusiveMaximum: 10,
      minimum: 1,
      exclusiveMinimum: 1,
      maxLength: 5,
      minLength: 1,
      maxItems: 5,
      minItems: 1,
      maxProperties: 5,
      minProperties: 1,
      maxContains: 2,
      minContains: 1,
      unknownKey: "drop-me",
    };
    const out = keep(plain) as Record<string, unknown>;
    for (const [k, v] of Object.entries(plain)) {
      if (k === "unknownKey") expect(Object.hasOwn(out, k)).toBe(false);
      else expect(out[k]).toStrictEqual(v);
    }
    expect(out[STEP]).toBe(true);
  });

  it("recurses into propertyNames and else, and preserves $schema/definitions/$defs when refIsAlone", () => {
    const out = keep({
      propertyNames: { minLength: 1, format: "email" },
      if: { type: "string" },
      then: { minLength: 2 },
      else: { type: "number", pattern: "^1" },
    }) as Record<string, unknown>;
    expect(out.propertyNames).toStrictEqual({ minLength: 1, [STEP]: true });
    expect(out.else).toStrictEqual({ type: "number", [STEP]: true });

    const alone = checkableOf(
      {
        $schema: "http://json-schema.org/draft-07/schema",
        $ref: "#/definitions/a",
        definitions: { a: { type: "string" } },
        $defs: { b: { type: "number" } },
        minLength: 99,
      },
      { refIsAlone: true, foreign: [] },
    ) as Record<string, unknown>;
    expect(alone).toStrictEqual({
      $schema: "http://json-schema.org/draft-07/schema",
      $ref: "#/definitions/a",
      definitions: { a: { type: "string", [STEP]: true } },
      $defs: { b: { type: "number", [STEP]: true } },
      [STEP]: true,
    });
  });

  it("treats every loose keyword as loose inside if/not/oneOf and drops exact MAX_SAFE_INTEGER? no, strictly above", () => {
    for (const keyword of [
      "patternProperties",
      "uniqueItems",
      "multipleOf",
      "unevaluatedProperties",
      "unevaluatedItems",
      "$dynamicRef",
    ]) {
      const out = keep({
        if: { [keyword]: {} },
        then: { type: "string" },
        else: { type: "number" },
      }) as Record<string, unknown>;
      expect(Object.hasOwn(out, "if"), keyword).toBe(false);
      expect(Object.hasOwn(out, "then"), keyword).toBe(false);
      expect(Object.hasOwn(out, "else"), keyword).toBe(false);
    }

    expect(
      Object.hasOwn(
        keep({ exclusiveMaximum: Number.MAX_SAFE_INTEGER }) as object,
        "exclusiveMaximum",
      ),
    ).toBe(true);
    expect(
      Object.hasOwn(
        keep({ exclusiveMinimum: -Number.MAX_SAFE_INTEGER }) as object,
        "exclusiveMinimum",
      ),
    ).toBe(true);

    // non-array allOf with loose oneOf still wraps into allOf
    expect(keep({ oneOf: [{ pattern: "^a" }] })).toStrictEqual({
      allOf: [{ anyOf: [{ [STEP]: true }], [STEP]: true }],
      [STEP]: true,
    });

    // null schema returns null; null property inside not is not loose and does not throw;
    // numeric string > MAX_SAFE_INTEGER is not rounded
    expect(checkableOf(null, reading)).toBeNull();
    expect(keep({ not: { properties: { x: null } } })).toStrictEqual({
      not: { properties: { x: null }, [STEP]: true },
      [STEP]: true,
    });
    expect(keep({ not: { const: "9007199254740993" } })).toStrictEqual({
      not: { const: "9007199254740993", [STEP]: true },
      [STEP]: true,
    });
  });
});
