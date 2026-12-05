import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openSourceProject, reachedSpecifiers } from "../../src/analysis/source-project.js";
import { projectOf, TEST_TSCONFIG } from "./project.js";

describe("#997: a project's sources are opened once, as the project's own", () => {
  it("its files are POSIX paths from the root, sorted; node_modules, dot folders and .d.ts are not its own", () => {
    const project = projectOf({
      "src/b.ts": "export const b = 1;",
      "src/a.ts": "export const a = 1;",
      "node_modules/dep/index.ts": "export const d = 1;",
      ".agboss/types.ts": "export const t = 1;",
      "src/types.d.ts": "export declare const x: number;",
    });

    expect(project.files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(project.sourceFile("src/a.ts")?.text).toContain("export const a");
    expect(project.sourceFile("src/nope.ts")).toBeUndefined();
  });

  it("a file outside the root or in a package is not the project's own", () => {
    const project = projectOf({ "src/a.ts": "import { x } from 'node:fs'; export const a = x;" });
    const lib = project.program.getSourceFiles().find((file) => file.isDeclarationFile);

    expect(lib).toBeDefined();
    expect(lib === undefined ? "?" : project.pathOf(lib)).toBeUndefined();
  });

  it("takes compiler options and files from the project's tsconfig, and only the files it names", () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-997-cfg-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/in.ts"), "export const a = 1;");
    writeFileSync(join(root, "other.ts"), "export const b = 1;");
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2020" }, include: ["src"] }),
    );

    const project = openSourceProject({ root });

    expect(project.files).toEqual(["src/in.ts"]);
    expect(project.options.target).toBe(7);
  });

  it("starts from the files it is told when given", () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-997-from-"));
    writeFileSync(join(root, "tsconfig.json"), TEST_TSCONFIG);
    writeFileSync(join(root, "a.ts"), "import './b.js'; export const a = 1;");
    writeFileSync(join(root, "b.ts"), "export const b = 1;");
    writeFileSync(join(root, "c.ts"), "export const c = 1;");

    expect(openSourceProject({ root, files: ["a.ts"] }).files).toEqual(["a.ts", "b.ts"]);
  });

  it("opens a named tsconfig", () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-997-named-"));
    writeFileSync(join(root, "a.ts"), "export const a = 1;");
    writeFileSync(
      join(root, "tsconfig.app.json"),
      JSON.stringify({ files: ["a.ts"], compilerOptions: { target: "ES2021" } }),
    );

    expect(openSourceProject({ root, tsconfig: "tsconfig.app.json" }).options.target).toBe(8);
  });
});

describe("#1460: a project is parsed once per text, and what it imports is read without parsing", () => {
  const folder = (files: Readonly<Record<string, string>>): string => {
    const root = mkdtempSync(join(tmpdir(), "agboss-1460-"));
    writeFileSync(join(root, "tsconfig.json"), TEST_TSCONFIG);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  };

  it("opened again, an unchanged file is the same parsed file and a changed one is read anew", () => {
    const root = folder({
      "a.ts": "import './b.js'; export const a = 1;",
      "b.ts": "export let b = 1;",
    });
    const first = openSourceProject({ root, files: ["a.ts"] });
    writeFileSync(join(root, "b.ts"), "export let b = 2;");

    const second = openSourceProject({ root, files: ["a.ts"] });

    expect(second.sourceFile("a.ts")).toBe(first.sourceFile("a.ts"));
    expect(second.sourceFile("b.ts")?.text).toBe("export let b = 2;");
    expect(first.sourceFile("b.ts")?.text).toBe("export let b = 1;");
  });

  it("every specifier the reached sources write, through every form of import; nothing of a file not reached", () => {
    const root = folder({
      "a.ts": "import { x } from 'node:fs'; export * from './b.js'; export const a = x;",
      "b.ts":
        "import type { C } from './c.js'; export const b = import('./dyn.js'); export type B = C;",
      "c.ts": "import { Tool } from '@agboss/core'; export class C {}",
      "dyn.ts": "const e = require('./e.js'); export const d = e;",
      "e.ts": "export const e = 1;",
      "unreached.ts": "import 'never-seen';",
      "node_modules/dep/index.ts": "import 'inside-a-dependency';",
    });

    expect([...reachedSpecifiers({ root, files: ["a.ts"] })].sort()).toEqual(
      ["./b.js", "./c.js", "./dyn.js", "./e.js", "@agboss/core", "node:fs"].sort(),
    );
  });

  it("a file read again unchanged gives what it gave; changed, what it says now", () => {
    const root = folder({ "a.ts": "import 'first';" });
    expect([...reachedSpecifiers({ root, files: ["a.ts"] })]).toEqual(["first"]);
    writeFileSync(join(root, "a.ts"), "import 'second';");

    expect([...reachedSpecifiers({ root, files: ["a.ts"] })]).toEqual(["second"]);
    expect([...reachedSpecifiers({ root, files: ["missing.ts"] })]).toEqual([]);
  });
});
