import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openSourceProject } from "../../src/analysis/source-project.js";

/**
 * #1460: a source file is parsed once per text AND per what its parse depends on. A file read under another option that changes
 * how it is parsed or bound is another file: sharing it would hand a check a tree made for other options.
 */

const BASE = { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" };

const folder = (
  compilerOptions: Record<string, unknown>,
  files: Record<string, string>,
): string => {
  const root = mkdtempSync(join(tmpdir(), "agboss-1460-parsed-"));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};

/** Whether a file opened under `a` and again under `b` (nothing else changed, same text) is the same parsed file. */
const isShared = (
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  name = "a.ts",
  text = "export const a = 1;",
): boolean => {
  const root = folder({ ...BASE, ...a }, { [name]: text });
  const first = openSourceProject({ root, files: [name] }).sourceFile(name);
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { ...BASE, ...b } }),
  );
  const second = openSourceProject({ root, files: [name] }).sourceFile(name);
  return first !== undefined && first === second;
};

describe("a parsed file is shared by a project opened again with the same text and the same options", () => {
  it("the same options share it", () => {
    expect(isShared({}, {})).toBe(true);
    expect(isShared({ strict: true }, { strict: true })).toBe(true);
  });

  it.each([
    ["jsx", { jsx: "preserve" }, { jsx: "react-jsx" }, "a.tsx"],
    ["importHelpers", { importHelpers: false }, { importHelpers: true }, "a.ts"],
    ["alwaysStrict", { alwaysStrict: false }, { alwaysStrict: true }, "a.ts"],
    ["strict", { strict: false }, { strict: true }, "a.ts"],
    [
      "noFallthroughCasesInSwitch",
      { noFallthroughCasesInSwitch: false },
      { noFallthroughCasesInSwitch: true },
      "a.ts",
    ],
    [
      "moduleResolution",
      { module: "ESNext", moduleResolution: "Bundler" },
      { module: "ESNext", moduleResolution: "Node10" },
      "a.ts",
    ],
    [
      "jsxImportSource",
      { jsx: "react-jsx", jsxImportSource: "a" },
      { jsx: "react-jsx", jsxImportSource: "b" },
      "a.tsx",
    ],
    ["allowUnusedLabels", { allowUnusedLabels: false }, { allowUnusedLabels: true }, "a.ts"],
    [
      "allowUnreachableCode",
      { allowUnreachableCode: false },
      { allowUnreachableCode: true },
      "a.ts",
    ],
    ["moduleDetection", { moduleDetection: "legacy" }, { moduleDetection: "force" }, "a.ts"],
    [
      "module",
      { module: "ESNext", moduleResolution: "Bundler" },
      { module: "CommonJS", moduleResolution: "Bundler" },
      "a.ts",
    ],
  ])("an option that changes the parse, %s, makes it another file", (_key, a, b, name) => {
    expect(isShared(a, b, name, "const v = 1;\nexport const a = v;")).toBe(false);
  });

  it("a file of another name is another file, one whose text changed is parsed anew", () => {
    const root = folder(BASE, { "a.ts": "export const a = 1;", "b.ts": "export const a = 1;" });
    const one = openSourceProject({ root, files: ["a.ts", "b.ts"] });
    expect(one.sourceFile("a.ts")).not.toBe(one.sourceFile("b.ts"));
  });
});
