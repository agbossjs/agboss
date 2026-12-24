/** #1843: a call's arguments against the server's own `inputSchema`, before anything is sent. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrameworkLog } from "../../../src/infrastructure/logger.js";
import { argumentsCheckOf } from "../../../src/tools/mcp/arguments-check.js";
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
    expect(refusal).toContain("to.iban must NOT have more than 4 characters");
    expect(refusal).toContain("the arguments must have required property 'reference'");
    expect(refusal).toContain('the arguments must NOT have additional properties: "note"');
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

  it("references that double at every level stop at the limit, and the next call is judged again", () => {
    const levels = Array.from({ length: 60 }, (_, level) => [
      `l${String(level)}`,
      { allOf: [1, 2].map(() => ({ $ref: `#/$defs/l${String(level + 1)}` })) },
    ]);
    const check = checkOf({
      type: "object",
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

  it("the steps of one call are not counted against the next", () => {
    const items = { type: "array", items: { type: "number" } };
    const check = checkOf(amount(items));
    const many = Array.from({ length: 15_000 }, () => 1);

    check("pay", { amount: many });
    check("pay", { amount: many });

    expect(warned).toEqual([]);
  });
});
