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

describe("freeVariablesOf: what a source declares", () => {
  it.each([
    ["const", "() => { const a = 1; return a; }"],
    ["let", "() => { let a = 1; return a; }"],
    ["var", "() => { var a = 1; return a; }"],
    ["function", "() => { function a() {} return a; }"],
    ["class", "() => { class A {} return A; }"],
    ["a generator function", "() => { function* g() {} return g; }"],
    ["catch", "() => { try { Math.abs(1); } catch (e) { return e; } }"],
    ["an object pattern", "() => { const { a, b } = Math; return a + b; }"],
    ["a renaming object pattern", "() => { const { a: x } = Math; return x; }"],
    ["an array pattern", "() => { const [a, b] = Math.min(); return a + b; }"],
    ["a later binding", "() => { const a = 1, b = 2; return a + b; }"],
    ["a later pattern binding", "() => { let a = 1, [b, c] = Math.min(); return a + b + c; }"],
    ["a later binding after a call", "() => { const a = Math.max(1, 2), b = 2; return a + b; }"],
    [
      "a later binding after a nested value",
      "() => { const a = [1, 2], b = {x: 1}; return a + b; }",
    ],
    ["parameters", "(a, b) => a + b"],
    ["a rest parameter", "(...rest) => rest.length"],
    ["a destructured parameter", "({ a, b: c }, [d]) => a + c + d"],
    ["a method", "(o) => o.m((q, r) => q + r)"],
    ["an async arrow", "async (x) => x"],
    ["a function expression", "function (a, b) { return a + b; }"],
    ["a named function expression", "function named(a) { return a; }"],
    ["a method after a block", "() => { if (Math.random()) {} \n return ((a) => a)(1); }"],
  ])("%s", (_name, source) => {
    expect(freeVariablesOf(source)).toEqual([]);
  });

  it("a binding that ends its statement does not declare what the next statement reads", () => {
    expect(freeVariablesOf("() => { const a = 1; later; }")).toEqual(["later"]);
    expect(freeVariablesOf("() => { const a = 1\n; const b = 2; return c; }")).toEqual(["c"]);
  });

  it("a comma inside brackets or a call is not a later binding", () => {
    expect(freeVariablesOf("() => { const a = f(1, outer); return a; }")).toEqual(["f", "outer"]);
    expect(freeVariablesOf("() => { const a = [1, outer]; return a; }")).toEqual(["outer"]);
    expect(freeVariablesOf("() => { const a = { k: 1, outer }; return a; }")).toEqual(["outer"]);
  });

  it("a comma in an argument list after a declaration is no later binding", () => {
    expect(freeVariablesOf("() => { let a; return g(1, h); }")).toEqual(["g", "h"]);
    expect(freeVariablesOf("() => { function a() {} return g(1, h); }")).toEqual(["g", "h"]);
  });

  it("a later binding stops at the enclosing bracket", () => {
    expect(freeVariablesOf("() => { { const a = 1; } return (y, z); }")).toEqual(["y", "z"]);
  });

  it("only function, class and the variable keywords declare after themselves; catch skips its bracket", () => {
    expect(freeVariablesOf("() => { try { Math.abs(1); } catch (e) { return e; } }")).toEqual([]);
    expect(freeVariablesOf("() => { try { Math.abs(1); } catch { return e; } }")).toEqual(["e"]);
  });

  it("a generator star is skipped, a plain function name is the first token", () => {
    expect(freeVariablesOf("() => { function* gen() {} return gen; }")).toEqual([]);
    expect(freeVariablesOf("() => { function gen() {} return gen; }")).toEqual([]);
  });

  it("a keyword is no name: `async`, `of`, `get`, `set`, `undefined`, `this` never come back", () => {
    expect(
      freeVariablesOf("async function () { for (const x of []) { await x; } return this; }"),
    ).toEqual([]);
    expect(freeVariablesOf("() => ({ get a() { return 1; }, set a(v) {} })")).toEqual(["a"]);
    expect(freeVariablesOf("(a) => a === undefined ? null : typeof a")).toEqual([]);
  });

  it("each keyword the scan skips is a keyword", () => {
    const words =
      "async await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null of return static super switch this throw true try typeof var void while with yield undefined get set".split(
        " ",
      );
    for (const word of words) expect(freeVariablesOf(`() => ${word}`)).toEqual([]);
  });

  it("a name declared only after a non-declaring keyword is free", () => {
    expect(freeVariablesOf("() => { return a; }")).toEqual(["a"]);
    expect(freeVariablesOf("() => { new a(); }")).toEqual(["a"]);
    expect(freeVariablesOf("() => { typeof a; }")).toEqual(["a"]);
  });

  it("a declaring keyword at the end of the source declares nothing and does not fail", () => {
    expect(freeVariablesOf("() => { const")).toEqual([]);
    expect(freeVariablesOf("() => { let [")).toEqual([]);
  });

  it("a call's arguments are no parameters, an arrow's `(` after a name is", () => {
    expect(freeVariablesOf("() => f(a, b)")).toEqual(["a", "b", "f"]);
    expect(freeVariablesOf("() => f(a, b) + 1")).toEqual(["a", "b", "f"]);
    expect(freeVariablesOf("() => { f(a); }")).toEqual(["a", "f"]);
    expect(freeVariablesOf("(x) => { g(x, y) }")).toEqual(["g", "y"]);
  });

  it("a call followed by a block is a method definition only after a name or a `}`", () => {
    expect(freeVariablesOf("() => { x = (a) \n { b; } }")).toEqual(["a", "b", "x"]);
    expect(freeVariablesOf("() => { m(a) { return a; } }")).toEqual(["m"]);
    expect(freeVariablesOf("() => { {} (a) { return a; } }")).toEqual([]);
  });

  it("an arrow whose parenthesis follows `}` or a name still reads its parameters as declared", () => {
    expect(freeVariablesOf("() => { {} (a) => a }")).toEqual([]);
  });

  it("a parameter list lists every top-level parameter and nothing nested as one", () => {
    expect(freeVariablesOf("(a, b, c) => a + b + c")).toEqual([]);
    expect(freeVariablesOf("(a = f(b), c) => a + c")).toEqual(["b", "f"]);
    expect(freeVariablesOf("(a = [b], c) => a + c")).toEqual(["b"]);
    expect(freeVariablesOf("({ a }, ...b) => a + b")).toEqual([]);
    expect(freeVariablesOf("([a, [b]], c) => a + b + c")).toEqual([]);
    expect(freeVariablesOf("(a, { b: c, d }) => a + c + d")).toEqual([]);
  });

  it("a name at the first position after the opening is a parameter even without a comma", () => {
    expect(freeVariablesOf("(a) => a")).toEqual([]);
    expect(freeVariablesOf("(...a) => a")).toEqual([]);
  });

  it("a lone parameter of an arrow is declared, a name before another token is not", () => {
    expect(freeVariablesOf("a => a")).toEqual([]);
    expect(freeVariablesOf("() => a")).toEqual(["a"]);
    expect(freeVariablesOf("a = 1")).toEqual(["a"]);
  });

  it("a pattern: a key before a colon is not declared, a shorthand and a renamed value are", () => {
    expect(freeVariablesOf("() => { const { a: b, c } = Math; return a; }")).toEqual(["a"]);
    expect(freeVariablesOf("() => { const [a, b] = Math; return a + b; }")).toEqual([]);
  });

  it("a pattern at a declaring keyword that is no pattern declares nothing", () => {
    expect(freeVariablesOf("() => { const (x) = 1; return x; }")).toEqual(["x"]);
    expect(freeVariablesOf("() => { const 5; return x; }")).toEqual(["x"]);
  });

  it("a name found after a `.` is a member and one before a `:` after `{` or `,` is a key", () => {
    expect(freeVariablesOf("(o) => o.name + o.other.third")).toEqual([]);
    expect(freeVariablesOf("() => ({ name: 1 })")).toEqual([]);
    expect(freeVariablesOf("() => ({ a: 1, name: 2 })")).toEqual([]);
    expect(freeVariablesOf("() => c ? name : 2")).toEqual(["c", "name"]);
    expect(freeVariablesOf("() => (a ? { x: 1 } : name)")).toEqual(["a", "name"]);
    expect(freeVariablesOf("() => [name]")).toEqual(["name"]);
    expect(freeVariablesOf("() => ({ ...name })")).toEqual(["name"]);
    expect(freeVariablesOf("() => ({ a: name })")).toEqual(["name"]);
  });

  it("a global is no free name, a name that only looks like one is", () => {
    expect(freeVariablesOf("() => [Math, JSON, Object, Date, process.env]")).toEqual([]);
    expect(freeVariablesOf("() => [toString, constructor]")).toEqual([]);
    expect(freeVariablesOf("() => [Mathx, jSON]")).toEqual(["Mathx", "jSON"]);
  });

  it("the free names come back once each and sorted", () => {
    expect(freeVariablesOf("() => zed + alpha + zed + mid + alpha")).toEqual([
      "alpha",
      "mid",
      "zed",
    ]);
    expect(freeVariablesOf("() => b + a + c")).toEqual(["a", "b", "c"]);
  });

  it("strings, comments and regexes hold no names; template parts do", () => {
    expect(freeVariablesOf("() => 'a' + \"b\" + /c/.test(d) /* e */ // f\n")).toEqual(["d"]);
    expect(freeVariablesOf("() => `a ${b} c ${d.e}`")).toEqual(["b", "d"]);
  });

  it("a name a function declares anywhere in the source is declared everywhere in it (the scan errs only toward free)", () => {
    expect(freeVariablesOf("() => { a; { const a = 1; } }")).toEqual([]);
  });

  it("holes and a trailing comma in a pattern declare what is there", () => {
    expect(freeVariablesOf("() => { const [, b] = Math.min(); return b; }")).toEqual([]);
    expect(freeVariablesOf("() => { const [a, , b] = Math.min(); return a + b; }")).toEqual([]);
    expect(freeVariablesOf("() => { const { a, } = Math; return a; }")).toEqual([]);
    expect(freeVariablesOf("() => { const [a, ] = Math.min(); return a; }")).toEqual([]);
    expect(freeVariablesOf("() => { const { , a } = Math; return a; }")).toEqual([]);
    expect(freeVariablesOf("() => { const { ...rest } = Math; return rest; }")).toEqual([]);
    expect(freeVariablesOf("() => { const [...rest] = Math.min(); return rest; }")).toEqual([]);
  });

  it("a computed key and a string key in a pattern", () => {
    expect(freeVariablesOf("() => { const { 'a-b': v } = Math; return v; }")).toEqual([]);
    expect(freeVariablesOf("() => { const { [key]: v } = Math; return v; }")).toEqual(["key"]);
    expect(freeVariablesOf("() => { const { [key] } = Math; return key; }")).toEqual(["key"]);
  });

  it("`var` declares later bindings as `const` and `let` do", () => {
    expect(freeVariablesOf("() => { var a = 1, b = 2; return a + b; }")).toEqual([]);
    expect(freeVariablesOf("() => { let a = 1, b = 2; return a + b; }")).toEqual([]);
    expect(freeVariablesOf("() => { const a = 1, b = 2; return a + b; }")).toEqual([]);
    expect(freeVariablesOf("() => { function a() {} , b; }")).toEqual(["b"]);
  });

  it("a later binding stops at the end of its statement and at the enclosing bracket", () => {
    expect(freeVariablesOf("() => { const a = 1; x, y; }")).toEqual(["x", "y"]);
    expect(freeVariablesOf("() => { { const a = 1 } [ , y ] }")).toEqual(["y"]);
    expect(
      freeVariablesOf("() => { const a = function () { Math.abs(1); }, b = 2; return a + b; }"),
    ).toEqual([]);
    expect(freeVariablesOf("() => { const a = f(1, x), b = 2; return a + b; }")).toEqual([
      "f",
      "x",
    ]);
  });

  it("blocks in a row are no parameter lists, a parenthesis at the start of the source is none without an arrow", () => {
    expect(freeVariablesOf("() => { {} { a } {} }")).toEqual(["a"]);
    expect(freeVariablesOf("(a) { return a; }")).toEqual(["a"]);
    expect(freeVariablesOf("(a) => a")).toEqual([]);
  });

  it("a name at the very start or very end of the source", () => {
    expect(freeVariablesOf("limit")).toEqual(["limit"]);
    expect(freeVariablesOf("() => limit")).toEqual(["limit"]);
    expect(freeVariablesOf("limit.value")).toEqual(["limit"]);
    expect(freeVariablesOf("")).toEqual([]);
  });

  it("a generator's star, a function without a name", () => {
    expect(freeVariablesOf("function* () { return 1; }")).toEqual([]);
    expect(freeVariablesOf("() => { function* gen(a) { return a; } return gen; }")).toEqual([]);
  });

  it("an element ending in a comma before a nested close does not end its pattern early", () => {
    expect(freeVariablesOf("() => { const [[a,], c] = Math.min(); return a + c; }")).toEqual([]);
    expect(freeVariablesOf("() => { const { k: { a, }, c } = Math; return a + c; }")).toEqual([]);
    expect(freeVariablesOf("([[a,], c]) => a + c")).toEqual([]);
  });

  it("`catch (e) { … }` declares its parameter, a `catch { … }` nothing", () => {
    expect(freeVariablesOf("() => { try { Math.abs(1); } catch (e) { return e; } }")).toEqual([]);
    expect(freeVariablesOf("() => { try { Math.abs(1); } catch { return e; } }")).toEqual(["e"]);
    expect(freeVariablesOf("() => { try { Math.abs(1); } catch (e) { return f; } }")).toEqual([
      "f",
    ]);
  });
});
