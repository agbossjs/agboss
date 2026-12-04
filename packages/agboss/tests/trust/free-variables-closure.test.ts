/**
 * #1466 (a defect the mutation shard found): a name that only looks declared hid a closure value from the
 * surface. A condition `if (limit) {` read as the parameter list of a method, and a default value in a
 * binding pattern `{ a = limit }` read as one more binding — so `limit` was no free name and a change of it
 * changed no hash. The scan errs only toward free.
 */
import { describe, expect, it } from "vitest";
import { freeVariablesOf } from "../../src/trust/free-variables.js";

describe("freeVariablesOf: a name that is read, never declared", () => {
  it.each(["if", "while", "for", "switch", "with"])("the condition of `%s ( … ) { … }`", (word) => {
    expect(freeVariablesOf(`() => { ${word} (limit) { return 1; } }`)).toEqual(["limit"]);
  });

  it("a method's and a function's parameters are still declared", () => {
    expect(freeVariablesOf("() => ({ run(a) { return a; } })")).toEqual(["run"]);
    expect(freeVariablesOf("function (a) { return a; }")).toEqual([]);
    expect(freeVariablesOf("() => { m(a) { return a; } }")).toEqual(["m"]);
  });

  it("a default value in an object or array pattern is read, its binding declared", () => {
    expect(freeVariablesOf("() => { const { a = limit } = Math; return a; }")).toEqual(["limit"]);
    expect(freeVariablesOf("() => { const [a = limit, b] = Math.min(); return a + b; }")).toEqual([
      "limit",
    ]);
    expect(freeVariablesOf("() => { const { a: b = limit, c } = Math; return b + c; }")).toEqual([
      "limit",
    ]);
    expect(freeVariablesOf("({ a = limit, b }) => a + b")).toEqual(["limit"]);
    expect(freeVariablesOf("() => { const { a = f(x, y), b } = Math; return a + b; }")).toEqual([
      "f",
      "x",
      "y",
    ]);
    expect(freeVariablesOf("() => { const { a = [x, { y }], b } = Math; return a + b; }")).toEqual([
      "x",
      "y",
    ]);
    expect(freeVariablesOf("() => { const { a: { b = x }, c } = Math; return b + c; }")).toEqual([
      "x",
    ]);
  });

  it("a computed key in an object pattern is read", () => {
    expect(freeVariablesOf("() => { const { [key]: v } = Math; return v; }")).toEqual(["key"]);
  });

  it("a `catch` with no parenthesis declares nothing: what follows it is its block", () => {
    expect(freeVariablesOf("() => { try { Math.abs(1); } catch { limit; } }")).toEqual(["limit"]);
    expect(freeVariablesOf("() => { try { Math.abs(1); } catch (e) { return e; } }")).toEqual([]);
    expect(
      freeVariablesOf("() => { try { Math.abs(1); } catch ({ message }) { return message; } }"),
    ).toEqual([]);
  });
});
