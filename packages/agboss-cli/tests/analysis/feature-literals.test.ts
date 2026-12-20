/**
 * #1703 AC1/AC2: a `defineFeatures` call is read as data: its feature versions are the framework's own
 * hashes, without loading the file; a call that is not literal data (an environment read, a computed
 * text, a spread) is a finding. Unit tests of `feature-literals.ts`, the shard `features`'.
 */
import { defineFeatures, Decision } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { featuresDefinedInText } from "../../src/analysis/feature-literals.js";

const HEAD = 'import { defineFeatures, Decision } from "@agboss/core";\n';
const read = (body: string) => featuresDefinedInText("a.features.ts", `${HEAD}${body}`);

describe("#1703 AC2: the versions read from the source are the framework's", () => {
  it("AC2: a literal set has the hashes defineFeatures gives the same data", () => {
    const [found] = read(`export const tone = defineFeatures({
      group: "tone", tags: ["safety"],
      features: {
        angry: Decision.boolean("Is the customer angry?"),
        "topic-id": Decision.choice("What is it about?", { billing: "money", tech: null }),
        urgency: Decision.score(\`How urgent?\`, ["none", "low", "high"] as const),
      },
    });`);

    const real = defineFeatures({
      group: "tone",
      tags: ["safety"],
      features: {
        angry: Decision.boolean("Is the customer angry?"),
        "topic-id": Decision.choice("What is it about?", { billing: "money", tech: null }),
        urgency: Decision.score("How urgent?", ["none", "low", "high"]),
      },
    });
    expect(found?.problems).toEqual([]);
    expect(found?.set?.hashes).toEqual(real.hashes);
    expect(found?.set?.hash).toBe(real.hash);
    expect(found?.set?.placementOf("angry")).toEqual({ group: "tone", tags: ["safety"] });
    expect(found?.line).toBe(2);
  });

  it("AC2: a boolean's two meanings are read", () => {
    const [found] = read(
      'export const s = defineFeatures({ features: { b: Decision.boolean("Is it?", { true: "yes", false: "no" }) } });',
    );
    expect(found?.set?.questions.b).toEqual(
      Decision.boolean("Is it?", { true: "yes", false: "no" }),
    );
  });

  it("AC2: every call of a file is read; a file with none holds none", () => {
    expect(
      read(`const a = defineFeatures({ features: { a: Decision.boolean("a?") } });
            const b = defineFeatures({ features: { b: Decision.boolean("b?") } });`).map(
        (one) => one.line,
      ),
    ).toEqual([2, 3]);
    expect(read("export const x = 1;")).toEqual([]);
  });
});

describe("#1703 AC1: a set is literal data only", () => {
  const problemOf = (body: string): string | undefined => read(body)[0]?.problems[0]?.message;

  it.each([
    [
      "an environment read",
      'defineFeatures({ features: { a: Decision.boolean(process.env.Q ?? "?") } })',
    ],
    [
      "a text computed at import",
      "defineFeatures({ features: { a: Decision.boolean(`is ${Date.now()}?`) } })",
    ],
    ["a concatenation", 'defineFeatures({ features: { a: Decision.boolean("a" + "b") } })'],
    ["an identifier", 'const q = "a?"; defineFeatures({ features: { a: Decision.boolean(q) } })'],
    ["a spread of features", "defineFeatures({ features: { ...other } })"],
    ["a computed key", 'defineFeatures({ features: { [key]: Decision.boolean("a?") } })'],
    ["a shorthand feature", "defineFeatures({ features: { a } })"],
    ["a feature that is no builder", "defineFeatures({ features: { a: build() } })"],
    ["options that are no literal", "defineFeatures(options)"],
    ["no options", "defineFeatures()"],
    ["features that are no literal", "defineFeatures({ features })"],
  ])("AC1: %s is a finding", (_name, body) => {
    const [found] = read(body);
    expect(found?.set).toBeUndefined();
    expect(found?.problems.length).toBeGreaterThan(0);
  });

  it("AC1: the framework's own refusals are findings too: an empty set, a bad id, one option", () => {
    expect(problemOf("defineFeatures({ features: {} })")).toMatch(/at least one feature/u);
    expect(problemOf('defineFeatures({ features: { "bad id": Decision.boolean("a?") } })')).toMatch(
      /letters, digits/u,
    );
    expect(
      problemOf('defineFeatures({ features: { a: Decision.choice("a?", { x: null }) } })'),
    ).toMatch(/at least 2 options/u);
  });

  it("AC1: the finding is at the line of what is not literal", () => {
    const [found] = read(`defineFeatures({
      features: {
        a: Decision.boolean("fine?"),
        b: Decision.boolean(process.env.B),
      },
    });`);
    expect(found?.problems[0]?.line).toBe(5);
  });
});

describe("#1703 AC1: what makes a call not literal data is told exactly", () => {
  const messageOf = (body: string): string | undefined => read(body)[0]?.problems[0]?.message;
  const NOT_DATA = "is not literal data (no environment, IO or computed text at import)";

  it("AC1: a computed key, a spread, a shorthand and a method are told by what they are", () => {
    expect(messageOf('defineFeatures({ features: { [k]: Decision.boolean("a?") } })')).toBe(
      "a computed key",
    );
    expect(messageOf("defineFeatures({ features: { ...other } })")).toBe(
      "a spread, a shorthand or a method",
    );
    expect(messageOf("defineFeatures({ features: { a } })")).toBe(
      "a spread, a shorthand or a method",
    );
    expect(messageOf("defineFeatures({ features: { a() {} } })")).toBe(
      "a spread, a shorthand or a method",
    );
    expect(messageOf('defineFeatures({ group, features: { a: Decision.boolean("a?") } })')).toBe(
      "a spread, a shorthand or a method",
    );
  });

  it("AC1: a template with a substitution, an identifier, a call, a number are told by their kind", () => {
    expect(messageOf("defineFeatures({ features: { a: Decision.boolean(`is ${x}?`) } })")).toBe(
      `TemplateExpression ${NOT_DATA}`,
    );
    expect(messageOf("defineFeatures({ features: { a: Decision.boolean(text) } })")).toBe(
      `Identifier ${NOT_DATA}`,
    );
    expect(messageOf("defineFeatures({ features: { a: Decision.boolean(text()) } })")).toBe(
      `CallExpression ${NOT_DATA}`,
    );
    expect(messageOf("defineFeatures({ features: { a: Decision.boolean(5) } })")).toContain(
      NOT_DATA,
    );
    expect(messageOf("defineFeatures({ features: { 5: Decision.boolean(true) } })")).toBe(
      `TrueKeyword ${NOT_DATA}`,
    );
  });

  it("AC1: what is not a Decision builder, or no call at all, says what a feature is", () => {
    const FEATURE = "a feature is Decision.boolean, Decision.choice or Decision.score";
    expect(messageOf("defineFeatures({ features: { a: 5 } })")).toBe(FEATURE);
    expect(messageOf('defineFeatures({ features: { a: make("a?") } })')).toBe(FEATURE);
    expect(messageOf('defineFeatures({ features: { a: Other.boolean("a?") } })')).toBe(FEATURE);
    expect(messageOf('defineFeatures({ features: { a: Decision.image("a?") } })')).toBe(FEATURE);
    expect(messageOf('defineFeatures({ features: { a: a.Decision.boolean("a?") } })')).toBe(
      FEATURE,
    );
    expect(messageOf("defineFeatures({ features: { a: Decision.boolean } })")).toBe(FEATURE);
  });

  it("AC1: the instructions are a text, the options and features are object literals", () => {
    expect(messageOf("defineFeatures({ features: { a: Decision.boolean(null) } })")).toBe(
      "the instructions are a text literal",
    );
    expect(messageOf("defineFeatures({ features: { a: Decision.boolean() } })")).toBe(
      "the instructions are a text literal",
    );
    expect(messageOf("defineFeatures(options)")).toBe("the options are an object literal");
    expect(messageOf("defineFeatures({ features })")).toBe("a spread, a shorthand or a method");
    expect(messageOf("defineFeatures({ features: list })")).toBe(
      "features is an object literal of Decision builders",
    );
    expect(messageOf("defineFeatures({ group: 'g' })")).toBe(
      "features is an object literal of Decision builders",
    );
    expect(messageOf("defineFeatures()")).toBe("defineFeatures takes its options");
  });

  it("AC1: a problem is at the line of what is not literal, the call's line is the call's", () => {
    const [found] = read(
      "\n\ndefineFeatures({\n  features: {\n    a: Decision.boolean(text),\n  },\n});",
    );

    expect(found?.line).toBe(4);
    expect(found?.problems).toEqual([{ line: 6, message: `Identifier ${NOT_DATA}` }]);
  });
});

describe("#1703 AC2: what is read as data", () => {
  it("AC2: only a call of the name defineFeatures is a set, however it is reached", () => {
    expect(read('other({ features: { a: Decision.boolean("a?") } });')).toEqual([]);
    expect(read('x.defineFeatures({ features: { a: Decision.boolean("a?") } });')).toEqual([]);
    expect(read('defineFeatures2({ features: { a: Decision.boolean("a?") } });')).toEqual([]);
  });

  it("AC2: a call nested in other code is found, and one inside a set's own arguments is not looked for again", () => {
    const found = read(
      'export const sets = () => [defineFeatures({ features: { a: Decision.boolean("a?") } })];',
    );

    expect(found).toHaveLength(1);
    expect(found[0]?.set?.ids).toEqual(["a"]);
  });

  it("AC2: the group and tags are read when they are text and a list, left alone otherwise", () => {
    const withBoth = read(
      'defineFeatures({ group: "g", tags: ["t", "u"], features: { a: Decision.boolean("a?") } });',
    )[0]?.set;
    const without = read(
      'defineFeatures({ group: null, tags: null, features: { a: Decision.boolean("a?") } });',
    )[0]?.set;

    expect(withBoth?.placementOf("a")).toEqual({ group: "g", tags: ["t", "u"] });
    expect(without?.placementOf("a")).toEqual({ group: undefined, tags: [] });
  });

  it("AC2: an `as const`, a `satisfies` and a parenthesis around a literal are looked through", () => {
    const [found] = read(
      'defineFeatures({ features: { a: (Decision.choice("a?", { x: null, y: "why" } as const)) } });',
    );
    const [typed] = read(
      'defineFeatures({ features: { a: Decision.boolean("a?" satisfies string) } });',
    );

    expect(found?.set?.questions.a).toEqual(Decision.choice("a?", { x: null, y: "why" }));
    expect(typed?.problems).toEqual([]);
  });

  it("AC2: true and false are not literal data of a feature", () => {
    expect(
      read("defineFeatures({ features: { a: Decision.boolean('a?', false) } });")[0]?.problems[0]
        ?.message,
    ).toBe("FalseKeyword is not literal data (no environment, IO or computed text at import)");
  });

  it("AC2: a score's levels and a boolean's meanings are read; a builder the framework refuses is a problem with its message", () => {
    const [score] = read(
      'defineFeatures({ features: { u: Decision.score("How?", ["low", "high"]) } });',
    );
    const [one] = read('defineFeatures({ features: { u: Decision.score("How?", ["low"]) } });');

    expect(score?.set?.questions.u).toEqual(Decision.score("How?", ["low", "high"]));
    expect(one?.problems[0]?.message).toContain("needs at least 2 levels");
  });

  it("AC2: a key written as a string or a number is the id", () => {
    const [found] = read(
      "defineFeatures({ features: { 'dash-id': Decision.boolean('a?'), 7: Decision.boolean('b?') } });",
    );

    expect(found?.set?.ids).toEqual(["7", "dash-id"]);
  });

  it("AC2: a file read twice by name is read the same", () => {
    const text = `${HEAD}export const a = defineFeatures({ features: { a: Decision.boolean("a?") } });`;

    expect(featuresDefinedInText("x.ts", text)[0]?.set?.hash).toBe(
      featuresDefinedInText("y.mts", text)[0]?.set?.hash,
    );
  });
});
