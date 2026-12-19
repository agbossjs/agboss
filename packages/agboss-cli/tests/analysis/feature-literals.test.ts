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
