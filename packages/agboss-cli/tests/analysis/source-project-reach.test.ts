import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { reachedSpecifiers } from "../../src/analysis/source-project.js";
import { TEST_TSCONFIG } from "./project.js";

/** #1460: what the sources a project reaches import, read without parsing: which files it goes on into, and which it does not. */

const folder = (files: Readonly<Record<string, string>>): string => {
  const base = mkdtempSync(join(tmpdir(), "agboss-1460-reach-"));
  const root = join(base, "root");
  mkdirSync(root);
  writeFileSync(join(root, "tsconfig.json"), TEST_TSCONFIG);
  for (const [path, text] of Object.entries(files)) {
    const full = path.startsWith("../") ? join(base, path.slice(3)) : join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
};
const reached = (root: string, files?: string[]): string[] =>
  [...reachedSpecifiers(files === undefined ? { root } : { root, files })].sort();

describe("reachedSpecifiers goes on into the files of the project and no other", () => {
  const root = folder({
    "a.ts": [
      'import "./own.js";',
      'import "./types.js";',
      'import "./mtypes.mjs";',
      'import "./ctypes.cjs";',
      'import "dep";',
      'import "../outside/out.js";',
      'import "./notes.js";',
      'import "./nothing.js";',
      "",
    ].join("\n"),
    "own.ts": 'import "from-own";\n',
    "types.d.ts": 'import "from-types";\nexport declare const t: number;\n',
    "mtypes.d.mts": 'import "from-mtypes";\nexport declare const t: number;\n',
    "ctypes.d.cts": 'import "from-ctypes";\nexport declare const t: number;\n',
    "node_modules/dep/index.ts": 'import "from-dep";\n',
    "node_modules/dep/package.json": '{"name":"dep","main":"index.ts"}',
    "../outside/out.ts": 'import "from-outside";\n',
    "notes.ts": 'import "from-notes";\n',
  });

  it("reads the files of the project, not a declaration's, a dependency's, nor a file outside the root", () => {
    expect(reached(root, ["a.ts"])).toEqual(
      [
        "../outside/out.js",
        "./ctypes.cjs",
        "./mtypes.mjs",
        "./nothing.js",
        "./notes.js",
        "./own.js",
        "./types.js",
        "dep",
        "from-notes",
        "from-own",
      ].sort(),
    );
  });

  it("starts from every file its tsconfig names (a declaration file too) when it is told no files", () => {
    expect(reached(root)).toEqual(
      expect.arrayContaining(["from-own", "from-notes", "dep", "./own.js"]),
    );
    expect(reached(root)).not.toContain("from-dep");
    expect(reached(root)).toContain("from-types");
  });

  it("is empty for a project of nothing", () => {
    expect(reached(folder({ "readme.md": "nothing" }))).toEqual([]);
  });
});
