/** #866, decision 126 — at least two distinct regressed suites on one (provider, model); a judge never counts. */
import { describe, expect, it } from "vitest";
import { correlatedProvidersOf, MIN_CORRELATED_SUITES } from "../../src/eval/drift/index.js";

const on = (suite: string, ...models: [string, string][]) => ({
  suite,
  models: models.map(([provider, model]) => ({ provider, model })),
});

describe("correlatedProvidersOf", () => {
  it("two distinct suites that call one provider/model are a correlation, sorted", () => {
    expect(MIN_CORRELATED_SUITES).toBe(2);
    expect(
      correlatedProvidersOf([
        on("b", ["openai", "gpt-4.1"]),
        on("a", ["openai", "gpt-4.1"], ["anthropic", "claude-x"]),
        on("c", ["anthropic", "claude-x"]),
      ]),
    ).toEqual([
      { provider: "anthropic", model: "claude-x", suites: ["a", "c"] },
      { provider: "openai", model: "gpt-4.1", suites: ["a", "b"] },
    ]);
  });

  it("one suite, however many of its agents share the model, is not a correlation", () => {
    expect(correlatedProvidersOf([on("a", ["openai", "gpt-4.1"], ["openai", "gpt-4.1"])])).toEqual(
      [],
    );
    expect(correlatedProvidersOf([])).toEqual([]);
  });

  it("the same model under another provider, or another model of one provider, is another pair", () => {
    expect(
      correlatedProvidersOf([on("a", ["openai", "gpt-4.1"]), on("b", ["azure", "gpt-4.1"])]),
    ).toEqual([]);
    expect(
      correlatedProvidersOf([on("a", ["openai", "gpt-4.1"]), on("b", ["openai", "gpt-4.1-mini"])]),
    ).toEqual([]);
  });

  it("names that share a separator do not collide into one pair", () => {
    expect(correlatedProvidersOf([on("a", ["a/b", "c"]), on("b", ["a", "b/c"])])).toEqual([]);
  });

  it("the same suite listed twice is still one suite", () => {
    expect(
      correlatedProvidersOf([on("a", ["openai", "gpt-4.1"]), on("a", ["openai", "gpt-4.1"])]),
    ).toEqual([]);
  });

  it("pairs sort by provider first, then by model: the model of an earlier provider may sort later", () => {
    expect(
      correlatedProvidersOf([on("x", ["a", "z"], ["b", "a"]), on("y", ["a", "z"], ["b", "a"])]).map(
        (one) => `${one.provider}/${one.model}`,
      ),
    ).toEqual(["a/z", "b/a"]);
  });

  it("models of one provider sort by name", () => {
    expect(
      correlatedProvidersOf([
        on("a", ["p", "m2"], ["p", "m1"]),
        on("b", ["p", "m1"], ["p", "m2"]),
      ]).map((one) => one.model),
    ).toEqual(["m1", "m2"]);
  });
});
