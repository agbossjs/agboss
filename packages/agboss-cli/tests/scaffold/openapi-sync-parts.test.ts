/** #1625 AC4 — the parts of `--sync` one by one: the files it reads, what it deletes, and what it refuses with which sentence. */
import { basename } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { filesUnder, textOf } from "../../src/openapi-sync/files.js";
import { removedFiles } from "../../src/openapi-sync/removed.js";
import { ScaffoldUsageError } from "../../src/scaffold/errors.js";
import { planGenerate } from "../../src/scaffold/generate.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const diff = (removed: string[]) => ({ added: [], updated: [], removed });
const tool = (...dtos: string[]): string =>
  dtos.map((stem) => `import { X } from "../dto/${stem}.dto.js";\n`).join("");

describe("AC4: the files --sync reads", () => {
  it("AC4: a folder is read whole except dependencies, repository, build, state and scratch folders; a missing folder is none", () => {
    const root = freshRoot("files");
    writeFiles(root, {
      "src/a.ts": "A",
      "src/deep/b.ts": "B",
      "src/node_modules/x.ts": "",
      "src/.git/x": "",
      "src/dist/x.js": "",
      "src/.agboss/x": "",
      "src/.scaffold-tmp/x": "",
      "src/node_modulesx/kept.ts": "",
    });

    expect(filesUnder(root, "src").sort()).toEqual([
      "src/a.ts",
      "src/deep/b.ts",
      "src/node_modulesx/kept.ts",
    ]);
    expect(filesUnder(root, "nope")).toEqual([]);
    expect(textOf(root, "src/a.ts")).toBe("A");
  });
});

describe("AC4: what --sync deletes", () => {
  it("AC4: the DTO files a dropped tool reaches through other DTOs go too, once, even when they import each other; what another tool reaches stays", () => {
    const root = freshRoot("removed-closure");
    writeFiles(root, {
      "src/tools/gone.tool.ts": tool("a", "shared"),
      "src/tools/kept.tool.ts": tool("shared", "k"),
      "src/dto/a.dto.ts": 'import { B } from "./b.dto.js";\n',
      "src/dto/b.dto.ts": 'import { A } from "./a.dto.js";\nimport { C } from "./c.dto.js";\n',
      "src/dto/c.dto.ts": "",
      "src/dto/shared.dto.ts": 'import { S } from "./s.dto.js";\n',
      "src/dto/s.dto.ts": "",
      "src/dto/k.dto.ts": "",
    });

    expect(removedFiles(root, "src", diff(["gone-tool"])).sort()).toEqual([
      "src/dto/a.dto.ts",
      "src/dto/b.dto.ts",
      "src/dto/c.dto.ts",
      "src/tools/gone.tool.ts",
    ]);
  });

  it("AC4: a tool that is not there deletes nothing; two dropped tools delete both; the test goes where the project's vitest looks", () => {
    const root = freshRoot("removed-place");
    writeFiles(root, {
      "vitest.config.ts": 'export default { test: { include: ["tests/**/*.test.ts"] } };\n',
      "src/tools/one.tool.ts": tool("one"),
      "src/tools/two.tool.ts": tool("two"),
      "src/dto/one.dto.ts": "",
      "src/dto/two.dto.ts": "",
      "tests/tools/one.tool.test.ts": "",
      "src/tools/two.tool.test.ts": "",
    });

    expect(removedFiles(root, "src", diff(["absent-tool"]))).toEqual([]);
    expect(removedFiles(root, "src", diff(["one-tool", "two-tool"])).sort()).toEqual([
      "src/dto/one.dto.ts",
      "src/dto/two.dto.ts",
      "src/tools/one.tool.ts",
      "src/tools/two.tool.ts",
      "tests/tools/one.tool.test.ts",
    ]);
  });

  it("AC4: a path the generator does not make aborts the whole sync: a folder that climbs out, one with a space", () => {
    const root = freshRoot("removed-foreign");
    const sibling = freshRoot("removed-sibling");
    writeFiles(sibling, { "tools/x.tool.ts": "" });
    writeFiles(root, { "my dir/tools/x.tool.ts": "" });

    expect(() => removedFiles(root, `../${basename(sibling)}`, diff(["x-tool"]))).toThrowError(
      ScaffoldUsageError,
    );
    expect(() => removedFiles(root, `../${basename(sibling)}`, diff(["x-tool"]))).toThrowError(
      /is not a folder this generator writes in: nothing is synced/,
    );
    expect(() => removedFiles(root, "my dir", diff(["x-tool"]))).toThrowError(
      '"my dir" is not a folder this generator writes in: nothing is synced',
    );
  });

  it("AC4: a name that is no tool name is refused before anything is read, with its sentence", () => {
    const root = freshRoot("removed-name");

    expect(() => removedFiles(root, "src", diff(["../x-tool"]))).toThrowError(
      '"../x-tool" is no tool name: nothing is synced',
    );
    expect(() => removedFiles(root, "src", diff(["ok-tool", "Bad"]))).toThrowError(
      '"Bad" is no tool name: nothing is synced',
    );
  });
});

describe("AC4: what --sync refuses", () => {
  it("AC4: a name with no generated client (a service without its line is none) says so, naming where it looked", async () => {
    const root = freshRoot("sync-none");
    const line =
      '// @agboss-openapi {"version":1,"source":"p.yaml","specSha256":"a","operations":[]}\n';
    writeFiles(root, {
      "src/services/pets-api.service.ts": "export class PetsApiService {}\n",
      "src/other/services/zoo-api.service.ts": line,
    });

    await expect(planGenerate("openapi", "pets", { sync: true }, root)).rejects.toThrowError(
      "No client generated by agboss generate openapi for pets-api (no src/**/services/pets-api.service.ts with its @agboss-openapi line): generate it first",
    );
  });

  it("AC4: a client outside src/ is not looked for", async () => {
    const root = freshRoot("sync-outside-src");
    const line =
      '// @agboss-openapi {"version":1,"source":"p.yaml","specSha256":"a","operations":[]}\n';
    writeFiles(root, { "lib/services/pets-api.service.ts": line });

    await expect(planGenerate("openapi", "pets", { sync: true }, root)).rejects.toThrowError(
      /generate it first/,
    );
  });
});
