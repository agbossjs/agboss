/** #1625 AC4, the security review: `--sync` deletes the files of the tools a document dropped, at the paths the generator makes, nothing else. */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ScaffoldUsageError } from "../../src/scaffold/errors.js";
import { removedFiles } from "../../src/openapi-sync/removed.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const diff = (removed: string[]) => ({ added: [], updated: [], removed });

describe("AC4: what --sync deletes", () => {
  it("AC4: the dropped tool, its test and the DTO files only it reaches; the DTOs another tool reaches stay", () => {
    const root = freshRoot("removed");
    writeFiles(root, {
      "src/tools/gone.tool.ts":
        'import { A } from "../dto/gone-input.dto.js";\nimport { S } from "../dto/shared.dto.js";\n',
      "src/tools/kept.tool.ts": 'import { S } from "../dto/shared.dto.js";\n',
      "src/dto/gone-input.dto.ts": 'import { N } from "./gone-nested.dto.js";\n',
      "src/dto/gone-nested.dto.ts": "",
      "src/dto/shared.dto.ts": "",
      "src/tools/gone.tool.test.ts": "",
    });

    const files = removedFiles(root, "src", diff(["gone-tool"]));

    expect(files.sort()).toEqual([
      "src/dto/gone-input.dto.ts",
      "src/dto/gone-nested.dto.ts",
      "src/tools/gone.tool.test.ts",
      "src/tools/gone.tool.ts",
    ]);
  });

  it("AC4: only a tool file of the tools folder keeps a DTO: a helper there, or a tool of another folder, does not", () => {
    const root = freshRoot("removed-keepers");
    writeFiles(root, {
      "src/tools/gone.tool.ts":
        'import { A } from "../dto/own.dto.js";\nimport { B } from "../dto/missing.dto.js";\n',
      "src/tools/helper.ts": 'import { A } from "../dto/own.dto.js";\n',
      "src/other/another.tool.ts": 'import { A } from "../dto/own.dto.js";\n',
      "src/dto/own.dto.ts": "",
      "src/tools/gone.tool.test.ts": "",
    });

    expect(removedFiles(root, "src", diff(["gone-tool"])).sort()).toEqual([
      "src/dto/own.dto.ts",
      "src/tools/gone.tool.test.ts",
      "src/tools/gone.tool.ts",
    ]);
  });

  it("AC4: a folder with a dot in its name still finds the test beside the tool", () => {
    const root = freshRoot("removed-dot");
    writeFiles(root, { "my.tsx/tools/gone.tool.ts": "", "my.tsx/tools/gone.tool.test.ts": "" });

    expect(removedFiles(root, "my.tsx", diff(["gone-tool"])).sort()).toEqual([
      "my.tsx/tools/gone.tool.test.ts",
      "my.tsx/tools/gone.tool.ts",
    ]);
  });

  it.each(["../../victim-tool", "../victim-tool", "a/b-tool"])(
    "AC4: a name that climbs out (%s) deletes nothing: the whole sync is refused",
    (name) => {
      const root = freshRoot("removed-out");
      writeFiles(root, { "victim.tool.ts": "V", "src/tools/x.tool.ts": "" });

      expect(() => removedFiles(root, "src", diff([name]))).toThrowError(ScaffoldUsageError);
      expect(existsSync(join(root, "victim.tool.ts"))).toBe(true);
    },
  );
});

describe("AC4: nothing outside the project is deleted, whatever the project's test config says", () => {
  /** A project in a folder of its own, so that `..` from it is this test's folder too. */
  function project(prefix: string, include: string): { root: string; outer: string } {
    const outer = freshRoot(prefix);
    const root = join(outer, "project");
    mkdirSync(root);
    writeFiles(root, {
      "vitest.config.ts": `export default { test: { include: [${JSON.stringify(include)}] } };\n`,
      "src/tools/gone.tool.ts": "",
    });
    return { root, outer };
  }

  it("AC4: a test config that looks in ../shared puts the test there: the sync is refused and the shared test stays", () => {
    const { root, outer } = project("removed-shared", "../shared/**/*.test.ts");
    writeFiles(outer, { "shared/tools/gone.tool.test.ts": "S" });

    expect(() => removedFiles(root, "src", diff(["gone-tool"]))).toThrowError(
      '"../shared/tools/gone.tool.test.ts" is not a file inside the project: nothing is synced',
    );
    expect(existsSync(join(outer, "shared/tools/gone.tool.test.ts"))).toBe(true);
  });

  it("AC4: a test config that looks under an absolute folder is refused the same way", () => {
    const { root } = project("removed-absolute", "/abs/**/*.test.ts");
    writeFiles(root, { "abs/tools/gone.tool.test.ts": "A" });

    expect(() => removedFiles(root, "src", diff(["gone-tool"]))).toThrowError(
      '"/abs/tools/gone.tool.test.ts" is not a file inside the project: nothing is synced',
    );
  });

  it("AC4: a test config whose folder climbs out with a backslash (..\\shared) is refused too", () => {
    const { root } = project("removed-backslash", "..\\shared/**/*.test.ts");
    writeFiles(root, { "..\\shared/tools/gone.tool.test.ts": "B" });

    expect(() => removedFiles(root, "src", diff(["gone-tool"]))).toThrowError(
      /is not a file inside the project: nothing is synced/,
    );
  });

  it("AC4: a folder written from the disk's root (/src) is no folder the generator writes in", () => {
    const root = freshRoot("removed-leading-slash");
    writeFiles(root, { "src/tools/gone.tool.ts": "" });

    expect(() => removedFiles(root, "/src", diff(["gone-tool"]))).toThrowError(
      '"/src" is not a folder this generator writes in: nothing is synced',
    );
  });
});
