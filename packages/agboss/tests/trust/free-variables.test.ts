/** #1466: what a function's source reads from outside itself — the names its text cannot give a value to. */
import { describe, expect, it } from "vitest";
import { freeVariablesOf } from "../../src/trust/free-variables.js";

describe("freeVariablesOf", () => {
  it.each([
    ["a pure arrow", "(n) => n * 2"],
    ["a lone parameter", "n => n + 1"],
    [
      "locals and globals",
      "async (a, { b, c: d }) => { const x = [a, b, d].map((v) => v + 1); return Math.max(...x, Number(JSON.stringify(x))); }",
    ],
    ["a method call and a key", "(o) => ({ key: o.value.length, ok: true })"],
    ["a template", "(a) => `${a}-${a.length}`"],
    ["a regex and a string", "(s) => /a[/]b/.test(s) || s === 'limit'"],
    ["a declared function", "() => { function inner(q) { return q; } return inner(1); }"],
  ])("%s reads nothing from outside", (_name, source) => {
    expect(freeVariablesOf(source)).toEqual([]);
  });

  it.each([
    ["a closure constant", "(n) => n < limit", ["limit"]],
    ["an import", "async () => { await helper.run(); }", ["helper"]],
    ["a name in a template", "() => `${secret}`", ["secret"]],
  ])("%s is free", (_name, source, expected) => {
    expect(freeVariablesOf(source)).toEqual(expected);
  });
});
