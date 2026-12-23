/** #1589 — what misses an item when an intent change's scope does not cover it: the dimension and the words, and what a scope may say. */
import { describe, expect, it } from "vitest";
import {
  intentMissOf,
  parseIntentChange,
  scopeProblemsOf,
  whyIntentDoesNotCover,
  type IntentChange,
  type IntentTarget,
} from "../../src/eval/intent/index.js";

const intentOf = (scope: Partial<IntentChange["scope"]> = {}): IntentChange => ({
  id: "i",
  workflow: "desk",
  statement: "s",
  scope: { cohorts: ["region:eu"], ...scope },
});
const target = (more: Partial<IntentTarget> = {}): IntentTarget => ({
  itemId: "case:s/c",
  cohorts: ["*", "region:eu"],
  ...more,
});

describe("what misses an item", () => {
  it("an invariant first: no scope covers one, and it says whose", () => {
    expect(intentMissOf(intentOf(), target({ cohorts: ["*", "invariant:true"] }))).toEqual({
      dimension: "invariant",
      why: "case:s/c guards an invariant: no intent change covers an invariant",
    });
    expect(whyIntentDoesNotCover(intentOf(), { cohorts: ["security:x"] })).toBe(
      "the item guards an invariant: no intent change covers an invariant",
    );
  });

  it("the cohorts next, naming the scope's and the item's", () => {
    expect(intentMissOf(intentOf(), target({ cohorts: ["*", "region:us", "region:us"] }))).toEqual({
      dimension: "cohorts",
      why: "(region:eu) does not cover the cohorts it had when it was approved (*, region:us)",
    });
    expect(
      intentMissOf(intentOf({ cohorts: ["*"] }), target({ cohorts: ["region:us"] })),
    ).toBeUndefined();
  });

  it("the nodes: unknown ones fail closed, a case needs one named, a suite's policy every one", () => {
    const named = intentOf({ nodes: ["a", "b"] });
    expect(intentMissOf(named, target())).toEqual({
      dimension: "nodes",
      why: "names nodes (a, b) and cannot be checked: the nodes the item ran when it was approved are not recorded and cannot be read from the base",
    });
    expect(intentMissOf(named, target({ nodes: [] }))?.dimension).toBe("nodes");
    expect(intentMissOf(named, target({ nodes: ["c", "d"] }))).toEqual({
      dimension: "nodes",
      why: "names nodes (a, b), which do not cover the nodes it ran when it was approved (c, d)",
    });
    expect(intentMissOf(named, target({ nodes: ["c", "a"] }))).toBeUndefined();
    const policy = { itemId: "suite-policy:s", cohorts: ["*", "region:eu"] };
    expect(intentMissOf(named, { ...policy, nodes: ["a", "b"] })).toBeUndefined();
    expect(intentMissOf(named, { ...policy, nodes: ["a", "c"] })?.dimension).toBe("nodes");
    // a policy with no nodes recorded is not covered by an empty list of them
    expect(intentMissOf(named, { ...policy, nodes: [] })?.dimension).toBe("nodes");
  });

  it("the cases: a case must be named, a suite's policy needs all of its active cases, nothing else is covered", () => {
    const named = intentOf({ cases: ["s/c", "case:s/d"] });
    expect(intentMissOf(named, target())).toBeUndefined();
    expect(intentMissOf(named, target({ itemId: "case:s/other" }))).toEqual({
      dimension: "cases",
      why: "names cases (case:s/c, case:s/d), which do not include case:s/other",
    });
    const policy = { itemId: "suite-policy:s", cohorts: ["*", "region:eu"] };
    expect(intentMissOf(named, { ...policy, suiteCaseIds: ["case:s/c"] })).toBeUndefined();
    expect(intentMissOf(named, { ...policy, suiteCaseIds: ["case:s/c", "case:s/e"] })).toEqual({
      dimension: "cases",
      why: "names cases (case:s/c, case:s/d), which do not include every active case of the suite, which retiring suite-policy:s covers",
    });
    expect(intentMissOf(named, { ...policy, suiteCaseIds: [] })?.dimension).toBe("cases");
    expect(intentMissOf(named, policy)?.dimension).toBe("cases");
    expect(intentMissOf(named, { itemId: "judge:j", cohorts: ["*", "region:eu"] })).toEqual({
      dimension: "cases",
      why: "names cases (case:s/c, case:s/d), which cover cases only: judge:j is no case",
    });
    expect(intentMissOf(named, { cohorts: ["*", "region:eu"] })?.why).toContain(
      "the item is no case",
    );
  });

  it("each dimension is checked after the one before it", () => {
    const strict = intentOf({ nodes: ["a"], cases: ["s/c"] });
    expect(intentMissOf(strict, target({ cohorts: ["region:us"], nodes: ["z"] }))?.dimension).toBe(
      "cohorts",
    );
    expect(intentMissOf(strict, target({ nodes: ["z"], itemId: "case:s/x" }))?.dimension).toBe(
      "nodes",
    );
    expect(intentMissOf(strict, target({ nodes: ["a"], itemId: "case:s/x" }))?.dimension).toBe(
      "cases",
    );
    expect(intentMissOf(strict, target({ nodes: ["a"] }))).toBeUndefined();
  });
});

describe("what a scope may say", () => {
  it("names each repeated node and case once, in words", () => {
    expect(
      scopeProblemsOf(intentOf({ nodes: ["a", "b", "a", "a"], cases: ["s/c", "case:s/c", "s/d"] })),
    ).toEqual([
      "its scope.nodes names a more than once",
      "its scope.cases names case:s/c more than once",
    ]);
    expect(scopeProblemsOf(intentOf({ nodes: ["a", "b"], cases: ["s/c", "s/d"] }))).toEqual([]);
  });

  it("a case reference is <suite>/<case>, with case: or without, and nothing around it", () => {
    const read = (cases: string) =>
      parseIntentChange(
        `id: i\nworkflow: desk\nstatement: s\nscope:\n  cohorts: ['*']\n  cases: [${cases}]\n`,
        { workflow: "desk", id: "i" },
      ).ok;
    for (const good of ["s/c", "case:s/c", "s-1/c.d", "a/cd", "0/x"])
      expect(read(`'${good}'`), good).toBe(true);
    for (const bad of [
      "c",
      "!s/c",
      "xcase:s/c",
      "s/c d",
      " s/c",
      "s/c/d",
      "s_x/c",
      "S/c",
      "s/",
      "/c",
      "-s/c",
      "case:/c",
    ])
      expect(read(`'${bad}'`), bad).toBe(false);
  });
});
