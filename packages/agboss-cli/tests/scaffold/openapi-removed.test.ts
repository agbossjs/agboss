/** #1625 AC4, the security review: `--sync` deletes the files of the tools a document dropped, at the paths the generator makes, nothing else. */
import { existsSync } from "node:fs";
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
