import { describe, expect, it } from "vitest";
import {
  closureOfStatement,
  declarationNamed,
  normalizedClosureText,
} from "../../src/analysis/closure.js";
import { projectOf } from "./project.js";

/** The closure text of `name` in the first file of a project of the given files. */
function textOf(files: Record<string, string>, name = "Root"): string {
  const project = projectOf(files);
  const [first] = Object.keys(files);
  const statement = declarationNamed(project, first ?? "", name);
  if (statement === undefined) throw new Error(`no ${name}`);
  return normalizedClosureText(closureOfStatement(project, statement));
}

const completeOf = (files: Record<string, string>, name = "Root"): boolean => {
  const project = projectOf(files);
  const statement = declarationNamed(project, Object.keys(files)[0] ?? "", name);
  if (statement === undefined) throw new Error(`no ${name}`);
  return closureOfStatement(project, statement).complete;
};

const root = (head: string, body = "return got(1);"): Record<string, string> => ({
  "a.ts": `${head}\nexport class Root { run() { ${body} } }`,
});

describe("D1: what the code imports from outside the project is part of the text", () => {
  it("another package, another imported name, another module, another framework import", () => {
    const base = textOf(root('import got from "got";'));

    expect(textOf(root('import got from "ky";'))).not.toBe(base);
    expect(textOf(root('import { got } from "got";'))).not.toBe(base);
    expect(
      textOf(root('import { readFile as r } from "node:fs/promises";', "return r('x');")),
    ).not.toBe(textOf(root('import { unlink as r } from "node:fs/promises";', "return r('x');")));
    expect(textOf(root('import { Tool } from "@agboss/core";', "return Tool;"))).not.toBe(
      textOf(root('import { Agent } from "@agboss/core";', "return Agent;")),
    );
    expect(textOf(root('import * as fs from "node:fs";', "return fs.rmSync;"))).not.toBe(
      textOf(root('import * as fs from "node:path";', "return fs.rmSync;")),
    );
  });

  it("the local name, quotes, `node:` prefix of a built-in and an unused import do not matter", () => {
    const base = textOf(
      root('import { readFile } from "node:fs/promises";', "return readFile('x');"),
    );

    expect(textOf(root("import { readFile } from 'fs/promises';", "return readFile('x');"))).toBe(
      base,
    );
    expect(
      textOf(
        root(
          'import { readFile } from "node:fs/promises";\nimport { stat } from "node:fs";',
          "return readFile('x');",
        ),
      ),
    ).toBe(base);
  });

  it("a re-export of a package through a project barrel and an `import x = require()` are seen", () => {
    const barrel = (pkg: string): Record<string, string> => ({
      "a.ts": 'import { got } from "./barrel.js";\nexport class Root { run() { return got(1); } }',
      "barrel.ts": `export { got } from "${pkg}";`,
    });
    const equals = (pkg: string): Record<string, string> => root(`import got = require("${pkg}");`);

    expect(textOf(barrel("got"))).not.toBe(textOf(barrel("ky")));
    expect(textOf(equals("got"))).not.toBe(textOf(equals("ky")));
  });

  it("a package name is not a project file: the closure stays inside the project", () => {
    expect(textOf(root('import got from "got";'))).toContain("external got#default");
  });
});

describe("D2: top-level code that is no declaration is part of the file's contribution", () => {
  const cfg = (statement: string): Record<string, string> => ({
    "a.ts": 'import { CFG } from "./cfg.js";\nexport class Root { run() { return CFG.rate; } }',
    "cfg.ts": `export const CFG = { rate: 1 };\n${statement}`,
  });

  it("a mutation of a referenced binding changes the text", () => {
    expect(textOf(cfg("CFG.rate = 2;"))).not.toBe(textOf(cfg("CFG.rate = 3;")));
    expect(textOf(cfg("CFG.rate = 2;"))).not.toBe(textOf(cfg("")));
  });

  it("a member added after a class, prototype patching, a registration call", () => {
    const klass = (statement: string): Record<string, string> => ({
      "a.ts": `export class Root { static limit = 1; }\n${statement}`,
    });

    expect(textOf(klass("Root.limit = 2;"))).not.toBe(textOf(klass("Root.limit = 3;")));
    expect(textOf(klass("Root.prototype.run = () => 1;"))).not.toBe(textOf(klass("")));
    expect(textOf(klass("register(Root);"))).not.toBe(textOf(klass("register(Root, 1);")));
    expect(textOf(klass("if (flag) Root.limit = 2;"))).not.toBe(textOf(klass("")));
  });

  it("code that names nothing referenced still counts, in a reached file", () => {
    expect(textOf(cfg("register(1);"))).not.toBe(textOf(cfg("register(2);")));
  });

  it("a file that does not contribute an entry does not", () => {
    const withOther = (statement: string): Record<string, string> => ({
      ...cfg(""),
      "other.ts": `export const o = 1;\n${statement}`,
    });

    expect(textOf(withOther("o2.x = 1;"))).toBe(textOf(withOther("o2.x = 2;")));
  });

  it("trivia around that code and a stray semicolon do not matter", () => {
    expect(textOf(cfg("CFG.rate = 2;"))).toBe(textOf(cfg("/* patch */ CFG.rate  =  2 ;;")));
  });
});

describe("D3: a side-effect import of a project file takes the module", () => {
  const files = (setup: string, bare = 'import "./setup.js";'): Record<string, string> => ({
    "a.ts": `${bare}\nexport class Root { run() { return 1; } }`,
    "setup.ts": setup,
  });

  it("the module of a bare import is in the closure; another module is another text", () => {
    expect(textOf(files("globalThis.x = 1;"))).not.toBe(textOf(files("globalThis.x = 2;")));
    expect(textOf(files("globalThis.x = 1;"))).toContain("globalThis");
    expect(textOf(files("export const s = 1;", 'import "./other.js";'))).not.toBe("");
  });

  it("is followed in a reached file, and transitively", () => {
    const chain = (deepest: string): Record<string, string> => ({
      "a.ts": 'import { h } from "./h.js";\nexport class Root { run() { return h; } }',
      "h.ts": 'import "./setup.js";\nexport const h = 1;',
      "setup.ts": 'import "./deeper.js";',
      "deeper.ts": deepest,
    });

    expect(textOf(chain("globalThis.y = 1;"))).not.toBe(textOf(chain("globalThis.y = 2;")));
  });

  it("a bare import of a package is an external; a cycle of bare imports ends", () => {
    expect(textOf(files("", 'import "reflect-metadata";'))).toContain(
      "external reflect-metadata#(side-effect)",
    );
    expect(textOf(files("", 'import "reflect-metadata";'))).not.toBe(
      textOf(files("", 'import "dotenv/config";')),
    );
    expect(
      textOf({
        "a.ts": 'import "./b.js";\nexport class Root {}',
        "b.ts": 'import "./a.js";',
      }),
    ).toContain("ClassDeclaration");
  });
});

describe("D4: require() is followed like a dynamic import", () => {
  it("a literal takes the project module, or is an external", () => {
    const req = (helper: string): Record<string, string> => ({
      "a.ts": 'export class Root { run() { return require("./helper.js"); } }',
      "helper.ts": helper,
    });

    expect(textOf(req("module.exports = 1;"))).not.toBe(textOf(req("module.exports = 2;")));
    expect(textOf(root("", 'return require("got");'))).not.toBe(
      textOf(root("", 'return require("ky");')),
    );
    expect(completeOf(req("module.exports = 1;"))).toBe(true);
  });

  it("a computed argument makes the closure incomplete; so does a missing one", () => {
    expect(completeOf(root("", "return require(name);"))).toBe(false);
    expect(completeOf(root("", "return require();"))).toBe(false);
    expect(completeOf(root("", "return import(`./x-${1}.js`);"))).toBe(false);
  });

  it("a local `require` made by createRequire is a require too", () => {
    const own = (helper: string): Record<string, string> => ({
      "a.ts":
        'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nexport class Root { run() { return require("./helper.js"); } }',
      "helper.ts": helper,
    });

    expect(textOf(own("module.exports = 1;"))).not.toBe(textOf(own("module.exports = 2;")));
  });
});

describe("the properties that already held stay", () => {
  it("comments, JSDoc, whitespace and quote style do not change the text", () => {
    const tight = root('import got from "got";', "return got('x');");
    const loose = {
      "a.ts": `import   got from 'got';
/** Root. */
export class Root {
  // go
  run() {
    return got("x"); /* done */
  }
}`,
    };

    expect(textOf(loose)).toBe(textOf(tight));
  });

  it("cycles end, barrels resolve, an unreached sibling is not part; a type-only import is followed but erased (decision 80)", () => {
    const files = (sibling: string, typeBody: string): Record<string, string> => ({
      "a.ts":
        'import type { T } from "./types.js";\nimport { b } from "./barrel.js";\nexport class Root { run(t: T) { return b(t); } }',
      "barrel.ts": 'export { b } from "./b.js";\nexport { s } from "./sibling.js";',
      "b.ts": 'import { Root } from "./a.js";\nexport const b = (t: unknown) => [t, Root];',
      "sibling.ts": `export const s = ${sibling};`,
      "types.ts": `export type T = ${typeBody};`,
    });

    expect(textOf(files("1", "string"))).toBe(textOf(files("2", "string")));
    expect(textOf(files("1", "string"))).toBe(textOf(files("1", "number")));
    expect(textOf(files("1", "string"))).toContain("VariableDeclaration b");
  });

  it("a JSON module is taken whole; a template-literal dynamic import is incomplete", () => {
    const json = (value: string): Record<string, string> => ({
      "a.ts": 'import data from "./data.json";\nexport class Root { run() { return data; } }',
      "data.json": `{ "k": ${value} }`,
    });

    expect(textOf(json("1"))).not.toBe(textOf(json("2")));
    expect(completeOf(root("", "return import(`./${name}.js`);"))).toBe(false);
  });
});
