import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import {
  closureOfNodes,
  closureOfStatement,
  declarationNamed,
} from "../../src/analysis/closure.js";
import type { Closure, ClosureOptions, NodesClosure } from "../../src/analysis/closure.js";
import { enterFile, walkOf } from "../../src/analysis/closure-walk.js";
import { projectOf, defined } from "./project.js";

/**
 * #1467, decisions 50 and 80 of #1453: the structure of a closure, entry by entry — how each statement got in, in what order, which
 * files, what is external, what is opaque, why it is not complete. The text of a closure is tested elsewhere; a digest is made of
 * this structure, so each way of getting in (`root`, `reference`, `module`, `toplevel`) and each option is pinned here.
 */

const shape = (closure: NodesClosure): readonly string[] =>
  closure.entries.map((one) => `${one.via}:${one.kind}:${one.name}@${one.file}`);

describe("the walk of one statement, by the ways a statement gets in", () => {
  const project = projectOf({
    "a.ts": [
      'import { helper } from "./b.js";',
      'import "./side.js";',
      'import * as ns from "./ns.js";',
      'import got from "got";',
      "export class Root { run() { return [helper(), ns, got, require('x'), import('y')]; } }",
      'console.log("a-top");',
    ].join("\n"),
    "b.ts": "export function helper() { return LIMIT; }\nconst LIMIT = 2;\nregister();\n",
    "side.ts": "export const s = 1;\nboot();\n",
    "ns.ts": "export const value = 1;\nexport function z() {}\nready();\n",
  });
  const root = defined(declarationNamed(project, "a.ts", "Root"));
  const closure = closureOfStatement(project, root);

  it("the root, a bare import's and a namespace's module whole, a reference, and each file's top-level code", () => {
    expect(shape(closure)).toEqual([
      "root:class:Root@a.ts",
      "module:variable:s@side.ts",
      "reference:function:helper@b.ts",
      "module:function:z@ns.ts",
      "module:variable:value@ns.ts",
      "reference:variable:LIMIT@b.ts",
      "toplevel:statement:(statement)@a.ts",
      "toplevel:statement:(statement)@side.ts",
      "toplevel:statement:(statement)@b.ts",
      "toplevel:statement:(statement)@ns.ts",
    ]);
  });
  it("the files sorted, what the code takes from outside sorted, complete", () => {
    expect(closure.files).toEqual(["a.ts", "b.ts", "ns.ts", "side.ts"]);
    expect(closure.externals).toEqual(["got#default", "x#(require)", "y#(import)"]);
    expect(closure.complete).toBe(true);
    expect(closure.reasons).toEqual([]);
    expect(closure.opaque).toEqual([]);
    expect(closure.root.via).toBe("root");
  });
  it("a module with nothing but code enters at its first statement, the rest of it follows as top-level code", () => {
    const only = projectOf({
      "a.ts": 'import "./only.js";\nexport class Root {}\n',
      "only.ts": "first();\nsecond();\n",
    });
    const found = closureOfStatement(only, defined(declarationNamed(only, "a.ts", "Root")));
    expect(shape(found)).toEqual([
      "root:class:Root@a.ts",
      "module:statement:(statement)@only.ts",
      "toplevel:statement:(statement)@only.ts",
    ]);
  });
  it("a module's imports are entries of their own kind, sorted by text among its declarations, then its code", () => {
    const mixed = projectOf({
      "a.ts": 'import "./m.js";\nexport class Root {}\n',
      "m.ts":
        'import { z } from "./z.js";\nexport function b() {}\nexport function a() {}\nrun(z);\n',
      "z.ts": "export const z = 1;\n",
    });
    const found = closureOfStatement(mixed, defined(declarationNamed(mixed, "a.ts", "Root")));
    expect(shape(found)).toEqual([
      "root:class:Root@a.ts",
      "module:function:a@m.ts",
      "module:function:b@m.ts",
      "module:other:default@m.ts",
      "reference:variable:z@z.ts",
      "toplevel:statement:(statement)@m.ts",
    ]);
  });
  it("a bare import of a package is an external line of its own", () => {
    const side = projectOf({
      "a.ts": 'import "dotenv/config";\nexport class Root {}\n',
    });
    const found = closureOfStatement(side, defined(declarationNamed(side, "a.ts", "Root")));
    expect(found.externals).toEqual(["dotenv/config#(side-effect)"]);
  });
});

describe("the options of a walk", () => {
  const project = projectOf({
    "a.ts": [
      'import { helper } from "./barrel.js";',
      'import { Held } from "./held.js";',
      'import { Bounded } from "./bounded.js";',
      "export class Root { run(n: string) { return [helper(), Held, Bounded, require(n), import(n)]; } }",
    ].join("\n"),
    "barrel.ts": 'export { helper } from "./b.js";\nexport * from "./star.js";\nbarrelTop();\n',
    "b.ts": "export function helper() { return 1; }\nbTop();\n",
    "star.ts": "export const unused = 1;\nstarTop();\n",
    "held.ts": "export class Held { m() { return other(); } }\nheldTop();\nfunction other() {}\n",
    "bounded.ts":
      'import { deep } from "./deep.js";\nexport class Bounded { m() { return deep(); } }\n',
    "deep.ts": "export const deep = () => 1;\n",
  });
  const root = defined(declarationNamed(project, "a.ts", "Root"));
  const walk = (options: ClosureOptions): Closure => closureOfStatement(project, root, options);
  const REFUSED = ["a.ts: a dynamic import or require with a computed argument: it may miss code"];

  it("with none, follows every reference, a barrel's top-level code too, and says what it could not follow", () => {
    const found = walk({});
    expect(shape(found)).toEqual([
      "root:class:Root@a.ts",
      "reference:function:helper@b.ts",
      "reference:class:Held@held.ts",
      "reference:class:Bounded@bounded.ts",
      "reference:function:other@held.ts",
      "reference:variable:deep@deep.ts",
      "toplevel:statement:(statement)@barrel.ts",
      "toplevel:statement:(statement)@b.ts",
      "toplevel:statement:(statement)@held.ts",
    ]);
    expect(found.files).toEqual(["a.ts", "b.ts", "barrel.ts", "bounded.ts", "deep.ts", "held.ts"]);
    expect(found.complete).toBe(false);
    expect(found.reasons).toEqual(REFUSED);
  });

  it("a boundary is an entry whose references are not followed", () => {
    const found = walk({ boundary: (s) => ts.isClassDeclaration(s) && s.name?.text === "Bounded" });
    expect(shape(found)).toContain("reference:class:Bounded@bounded.ts");
    expect(shape(found).some((one) => one.includes("deep"))).toBe(false);
    expect(found.files).toEqual(["a.ts", "b.ts", "barrel.ts", "bounded.ts", "held.ts"]);
  });

  it("the root is never a boundary", () => {
    const found = walk({ boundary: (s) => ts.isClassDeclaration(s) });
    expect(shape(found)).toContain("reference:function:helper@b.ts");
  });

  it("an opaque component is a marker, not an entry, and its file's code is not brought in", () => {
    const found = walk({
      opaque: (s) =>
        ts.isClassDeclaration(s) && s.name?.text === "Held" ? "component:Agent:Held" : undefined,
    });
    expect(shape(found)).toEqual([
      "root:class:Root@a.ts",
      "reference:function:helper@b.ts",
      "reference:class:Bounded@bounded.ts",
      "reference:variable:deep@deep.ts",
      "toplevel:statement:(statement)@barrel.ts",
      "toplevel:statement:(statement)@b.ts",
    ]);
    expect(found.opaque).toEqual(["component:Agent:Held"]);
    expect(found.files).toEqual(["a.ts", "b.ts", "barrel.ts", "bounded.ts", "deep.ts"]);
  });

  it("whole files enter every statement of each file the walk reaches, every module a barrel loads too", () => {
    const found = walk({ wholeFiles: {} });
    expect(shape(found)).toEqual([
      "root:class:Root@a.ts",
      "module:function:helper@b.ts",
      "module:function:other@held.ts",
      "module:statement:(statement)@barrel.ts",
      "module:statement:(statement)@b.ts",
      "module:variable:unused@star.ts",
      "module:statement:(statement)@star.ts",
      "reference:class:Held@held.ts",
      "module:statement:(statement)@held.ts",
      "reference:class:Bounded@bounded.ts",
      "reference:variable:deep@deep.ts",
    ]);
    expect(found.files).toEqual([
      "a.ts",
      "b.ts",
      "barrel.ts",
      "bounded.ts",
      "deep.ts",
      "held.ts",
      "star.ts",
    ]);
  });

  it("whole files leave a statement the options name, enter the rest", () => {
    const found = walk({
      wholeFiles: { leave: (s) => ts.isClassDeclaration(s) && s.name?.text === "Held" },
    });
    expect(shape(found)).not.toContain("module:class:Held@held.ts");
    expect(shape(found)).toContain("module:statement:(statement)@held.ts");
  });
});

describe("the walk from nodes inside a statement", () => {
  const project = projectOf({
    "a.ts": [
      'import { helper } from "./b.js";',
      "const LOCAL = 1;",
      "export class Root { run() { return [helper(), LOCAL, inner]; } }",
      "const inner = { a: 1 };",
      'console.log("a-top");',
    ].join("\n"),
    "b.ts": "export function helper() { return 1; }\nbTop();\n",
  });
  const file = defined(project.sourceFile("a.ts"));
  const cls = defined(file.statements.find(ts.isClassDeclaration));

  it("the statement the node is in is no entry: the node is the root, the file's code comes in with it", () => {
    const found = closureOfNodes(project, [cls.members[0] as ts.Node]);
    expect(shape(found)).toEqual([
      "reference:function:helper@b.ts",
      "reference:variable:LOCAL@a.ts",
      "reference:variable:inner@a.ts",
      "toplevel:statement:(statement)@a.ts",
      "toplevel:statement:(statement)@b.ts",
    ]);
    expect(found.files).toEqual(["a.ts", "b.ts"]);
  });

  it("a declaration inside a root is the root's own text, not another entry", () => {
    const decorated = projectOf({
      "a.ts": "export const OPTIONS = { a: 1, b: () => OPTIONS.a };\nexport const other = 1;\n",
    });
    const options = defined(decorated.sourceFile("a.ts")).statements[0] as ts.VariableStatement;
    const initializer = options.declarationList.declarations[0]?.initializer as ts.Node;
    // the `a` it reads is a property of the root itself: only the constant that holds the root is another entry
    expect(shape(closureOfNodes(decorated, [initializer]))).toEqual([
      "reference:variable:OPTIONS@a.ts",
    ]);
  });

  it("a node that is not in the project is refused", () => {
    const lib = defined(project.program.getSourceFiles().find((one) => one.isDeclarationFile));
    expect(() => closureOfNodes(project, [lib.statements[0] as ts.Node])).toThrow(
      "closureOfNodes: the node is not in the project",
    );
  });
});

describe("what a reference takes in, by the shape of what it names", () => {
  const rootOf = (files: Record<string, string>) => {
    const project = projectOf(files);
    return { project, root: defined(declarationNamed(project, "a.ts", "Root")) };
  };

  it("a member of a namespace import brings the member, never the whole module; the namespace alone brings it whole", () => {
    const base = {
      "ns.ts": "export const value = 1;\nexport const other = 2;\nready();\n",
    };
    const member = rootOf({
      ...base,
      "a.ts": 'import * as ns from "./ns.js";\nexport class Root { r() { return ns.value; } }\n',
    });
    expect(shape(closureOfStatement(member.project, member.root))).toEqual([
      "root:class:Root@a.ts",
      "reference:variable:value@ns.ts",
      "toplevel:statement:(statement)@ns.ts",
    ]);
    const whole = rootOf({
      ...base,
      "a.ts": 'import * as ns from "./ns.js";\nexport class Root { r() { return ns; } }\n',
    });
    expect(shape(closureOfStatement(whole.project, whole.root))).toEqual([
      "root:class:Root@a.ts",
      "module:variable:other@ns.ts",
      "module:variable:value@ns.ts",
      "toplevel:statement:(statement)@ns.ts",
    ]);
  });

  it("a member of a namespace that is not there still loads the module: its top-level code is part of the closure", () => {
    const found = rootOf({
      "a.ts": 'import * as ns from "./ns.js";\nexport class Root { r() { return ns.nothing; } }\n',
      "ns.ts": "export const value = 1;\nready();\n",
    });
    expect(shape(closureOfStatement(found.project, found.root))).toEqual([
      "root:class:Root@a.ts",
      "toplevel:statement:(statement)@ns.ts",
    ]);
  });

  it("a namespace a module re-exports under a name is a whole module when it is read as a value", () => {
    const found = rootOf({
      "a.ts": 'import * as b from "./barrel.js";\nexport class Root { r() { return b.ns; } }\n',
      "barrel.ts": 'export * as ns from "./ns.js";\n',
      "ns.ts": "export const value = 1;\nready();\n",
    });
    expect(shape(closureOfStatement(found.project, found.root))).toContain(
      "module:variable:value@ns.ts",
    );
  });

  it("a namespace import of a module that is no file of the project brings nothing", () => {
    const found = rootOf({
      "a.ts": 'import * as pkg from "pkg";\nexport class Root { r() { return pkg; } }\n',
      "node_modules/pkg/index.d.ts": "export declare const x: number;\n",
      "node_modules/pkg/package.json": '{"name":"pkg","types":"index.d.ts"}',
    });
    const closure = closureOfStatement(found.project, found.root);
    expect(shape(closure)).toEqual(["root:class:Root@a.ts"]);
    expect(closure.externals).toEqual(["pkg#*"]);
  });

  it("a name that no declaration of the project has is the module its import names, when that is a project file", () => {
    const found = rootOf({
      "a.ts": 'import { missing } from "./b.js";\nexport class Root { r() { return missing; } }\n',
      "b.ts": "export const present = 1;\nbTop();\n",
    });
    expect(shape(closureOfStatement(found.project, found.root))).toEqual([
      "root:class:Root@a.ts",
      "module:variable:present@b.ts",
      "toplevel:statement:(statement)@b.ts",
    ]);
  });

  it("a name a package re-exports through its own files brings nothing of those files", () => {
    const found = rootOf({
      "a.ts": 'import { Thing } from "pkg";\nexport class Root { r() { return Thing; } }\n',
      "node_modules/pkg/index.d.ts": 'export { Thing } from "./thing";\n',
      "node_modules/pkg/thing.d.ts": "export declare const Thing: number;\n",
      "node_modules/pkg/package.json": '{"name":"pkg","types":"index.d.ts"}',
    });
    const closure = closureOfStatement(found.project, found.root);
    expect(shape(closure)).toEqual(["root:class:Root@a.ts"]);
    expect(closure.files).toEqual(["a.ts"]);
    // the line of the package, and the one of its own re-export: the package is not walked
    expect(closure.externals).toEqual(["./thing#Thing", "pkg#Thing"]);
  });

  it("a type of a package is an external line unless a grammar erases the types", () => {
    const found = rootOf({
      "a.ts": 'import type { T } from "pkg";\nexport class Root { x!: T; }\n',
    });
    expect(closureOfStatement(found.project, found.root).externals).toEqual(["pkg#T"]);
    expect(
      closureOfStatement(found.project, found.root, { vouch: () => undefined }).externals,
    ).toEqual([]);
  });

  it("a declaration of another file is an entry, whatever place its text has in its file, one of the root itself is not", () => {
    const pad = "x".repeat(400);
    const found = rootOf({
      "a.ts": `export class Root { run() { /* ${pad} */ return helper(); } }\nimport { helper } from "./b.js";\n`,
      "b.ts": `export const padding = "${pad}";\nexport function helper() { return 1; }\n`,
    });
    const file = defined(found.project.sourceFile("a.ts"));
    const method = (file.statements[0] as ts.ClassDeclaration).members[0] as ts.Node;
    expect(shape(closureOfNodes(found.project, [method]))).toContain(
      "reference:function:helper@b.ts",
    );
    const self = rootOf({ "a.ts": "export class Root {}\nconst f = () => f();\n" });
    const declaration = (self.project.sourceFile("a.ts")?.statements[1] as ts.VariableStatement)
      .declarationList.declarations[0] as ts.Node;
    expect(shape(closureOfNodes(self.project, [declaration]))).toEqual([]);
  });

  it("a barrel that re-exports with export * passes its code on at every level of the way", () => {
    const found = rootOf({
      "a.ts": 'import { unused } from "./one.js";\nexport class Root { r() { return unused; } }\n',
      "one.ts": 'export * from "./two.js";\noneTop();\n',
      "two.ts": 'export * from "./star.js";\ntwoTop();\n',
      "star.ts": "export const unused = 1;\nstarTop();\n",
    });
    const closure = closureOfStatement(found.project, found.root);
    expect(shape(closure)).toEqual([
      "root:class:Root@a.ts",
      "reference:variable:unused@star.ts",
      "toplevel:statement:(statement)@one.ts",
      "toplevel:statement:(statement)@two.ts",
      "toplevel:statement:(statement)@star.ts",
    ]);
  });

  it("an opaque component's file is not entered by the way to it, nor are the files behind a barrel that leads only there", () => {
    const found = rootOf({
      "a.ts": 'import { Held } from "./barrel.js";\nexport class Root { r() { return Held; } }\n',
      "barrel.ts": 'export * from "./held.js";\nbarrelTop();\n',
      "held.ts": "export class Held {}\nheldTop();\n",
    });
    const closure = closureOfStatement(found.project, found.root, {
      opaque: (s) =>
        ts.isClassDeclaration(s) && s.name?.text === "Held" ? "component:Agent:Held" : undefined,
    });
    expect(shape(closure)).toEqual([
      "root:class:Root@a.ts",
      "toplevel:statement:(statement)@barrel.ts",
    ]);
    expect(closure.files).toEqual(["a.ts", "barrel.ts"]);
  });
});

describe("a walk of nodes", () => {
  const project = projectOf({
    "a.ts": "export const first = 1;\nexport class Root { run() { return String(1); } }\nreg();\n",
    "b.ts": "export class Bounded { m() { return deep; } }\nexport const deep = 1;\n",
    "c.ts": 'import { Bounded } from "./b.js";\nexport class Root { run() { return Bounded; } }\n',
  });
  it("brings in the top-level code of the file of its nodes though they name nothing of it", () => {
    const cls = project.sourceFile("a.ts")?.statements[1] as ts.ClassDeclaration;
    expect(shape(closureOfNodes(project, [cls.members[0] as ts.Node]))).toEqual([
      "toplevel:statement:(statement)@a.ts",
    ]);
  });
  it("does not look inside a boundary, and enters it", () => {
    const cls = project.sourceFile("c.ts")?.statements[1] as ts.ClassDeclaration;
    const found = closureOfNodes(project, [cls.members[0] as ts.Node], {
      boundary: (s) => ts.isClassDeclaration(s) && s.name?.text === "Bounded",
    });
    expect(shape(found)).toEqual(["reference:class:Bounded@b.ts"]);
    expect(shape(closureOfNodes(project, [cls.members[0] as ts.Node]))).toEqual([
      "reference:class:Bounded@b.ts",
      "reference:variable:deep@b.ts",
    ]);
  });
});

describe("the order and the markers of a closure", () => {
  it("the markers of the components it did not enter are sorted, whatever order they were met in", () => {
    const project = projectOf({
      "a.ts":
        'import { Zed, Alpha } from "./c.js";\nexport class Root { r() { return [Zed, Alpha]; } }\n',
      "c.ts": "export class Zed {}\nexport class Alpha {}\n",
    });
    const found = closureOfStatement(project, defined(declarationNamed(project, "a.ts", "Root")), {
      opaque: (s) =>
        ts.isClassDeclaration(s) ? `component:Agent:${s.name?.text ?? ""}` : undefined,
    });
    expect(found.opaque).toEqual(["component:Agent:Alpha", "component:Agent:Zed"]);
  });

  it("a namespace used as a value is a module, not a statement an opaque boundary is asked about", () => {
    const project = projectOf({
      "a.ts": 'import * as ns from "./ns.js";\nexport class Root { r() { return ns; } }\n',
      "ns.ts": "export const value = 1;\n",
    });
    const found = closureOfStatement(project, defined(declarationNamed(project, "a.ts", "Root")), {
      opaque: (s) => (ts.isClassDeclaration(s) ? "component:Agent:X" : undefined),
    });
    expect(shape(found)).toContain("module:variable:value@ns.ts");
  });

  it("a file two ways of reaching it share is entered once: its top-level code is not told twice", () => {
    const project = projectOf({
      "a.ts":
        'import "./side.js";\nimport { helper } from "./side.js";\nexport class Root { r() { return helper(); } }\n',
      "side.ts": "export function helper() { return 1; }\nboot();\nboot2();\n",
    });
    const found = closureOfStatement(project, defined(declarationNamed(project, "a.ts", "Root")));
    expect(shape(found).filter((one) => one.startsWith("toplevel")).length).toBe(2);
  });
});

describe("work done once", () => {
  it("a file entered again is not read again: its statements are not asked about", () => {
    const project = projectOf({ "a.ts": "first();\nsecond();\nexport class Root {}\n" });
    const spy = vi.spyOn(project, "pathOf");
    const walk = walkOf(project, {});
    const source = defined(project.sourceFile("a.ts"));
    enterFile(walk, source, "a.ts");
    const calls = spy.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    enterFile(walk, source, "a.ts");
    expect(spy.mock.calls.length).toBe(calls);
  });

  it("a file of a package an alias passes through is not entered: none of its statements is asked about", () => {
    const project = projectOf({
      "a.ts": 'import { Thing } from "pkg";\nexport class Root { r() { return Thing; } }\n',
      "node_modules/pkg/index.d.ts":
        'export { Thing } from "./thing";\ndeclare const Default: number;\nexport default Default;\n',
      "node_modules/pkg/thing.d.ts": "export declare const Thing: number;\n",
      "node_modules/pkg/package.json": '{"name":"pkg","types":"index.d.ts"}',
    });
    const asked: string[] = [];
    const original = project.pathOf;
    vi.spyOn(project, "pathOf").mockImplementation((file) => {
      asked.push(file.fileName);
      return original(file);
    });
    closureOfStatement(project, defined(declarationNamed(project, "a.ts", "Root")));
    // the file is asked about as the aliases and the declarations that name it are (three times); each of its statements would be asked again if it were entered
    expect(asked.filter((one) => one.endsWith("/pkg/index.d.ts")).length).toBeLessThanOrEqual(3);
  });
});
