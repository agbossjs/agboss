/**
 * In-process unit tests for the Day-2 shard (#1625): `ledger.ts`, `canonical-json.ts`, `safe-fs.ts`,
 * `symbol-refs.ts`, and `workflow-scope.ts`. Runs in a single process without spawning the CLI.
 */
import { chmodSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it, vi } from "vitest";
import { openProjectSource } from "../../src/cli/project-source.js";
import { canonicalPrettyJson } from "../../src/refactor/canonical-json.js";
import { ledgerItemsOf } from "../../src/refactor/ledger.js";
import { moveCandidates } from "../../src/refactor/moves.js";
import { ownFiles, refuseSharedFile } from "../../src/refactor/own-files.js";
import { refuseSymlink, safeCassetteFiles, safeWalk } from "../../src/refactor/safe-fs.js";
import {
  findAliasedImports,
  findTargetReferences,
  importClosure,
  referencesOtherFiles,
} from "../../src/refactor/symbol-refs.js";
import { applyWorkspace } from "../../src/refactor/transaction.js";
import { VirtualWorkspace } from "../../src/refactor/virtual-workspace.js";
import { targetsOf, type ComponentTarget } from "../../src/targets/component-targets.js";
import { targetsInWorkflow, workflowScopeOf } from "../../src/targets/workflow-scope.js";
import { freshRoot, removeRoots, TSCONFIG, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

// no DOM and no ambient types: a language service loads them all, past the test's time on a busy runner
const LEAN_TSCONFIG = JSON.stringify({
  ...(JSON.parse(TSCONFIG) as { compilerOptions: object }),
  compilerOptions: {
    ...(JSON.parse(TSCONFIG) as { compilerOptions: object }).compilerOptions,
    lib: ["ES2022"],
    types: [],
    skipLibCheck: true,
  },
});

const projectOf = (prefix: string, files: Readonly<Record<string, string>>) => {
  const root = freshRoot(prefix);
  writeFiles(root, { "tsconfig.json": LEAN_TSCONFIG, ...files });
  const project = openProjectSource({ root, files: Object.keys(files) });
  return { root, project };
};

describe("ledgerItemsOf", () => {
  it("returns an empty set when no ledger exists", () => {
    const root = freshRoot("ledger-missing");
    expect([...ledgerItemsOf(root)]).toEqual([]);
  });

  it("collects string item ids and skips blank lines and non-string items", () => {
    const root = freshRoot("ledger-valid");
    writeFiles(root, {
      "eval/approvals.jsonl": [
        "",
        "   ",
        JSON.stringify({ item: "case:s/a" }),
        JSON.stringify({ item: 42 }),
        JSON.stringify({ other: "x" }),
        JSON.stringify({ item: "case:s/b" }),
        "",
      ].join("\n"),
    });
    expect([...ledgerItemsOf(root)].sort()).toEqual(["case:s/a", "case:s/b"]);
  });

  it("fails closed with refactor.ledger-invalid on invalid JSON", () => {
    const root = freshRoot("ledger-bad-json");
    writeFiles(root, {
      "eval/approvals.jsonl": '{"item":"ok"}\n{broken\n',
    });
    expect(() => ledgerItemsOf(root)).toThrowError(
      expect.objectContaining({
        kind: "usage",
        code: "refactor.ledger-invalid",
        message: "eval/approvals.jsonl line 2 is not valid JSON: nothing was written",
      }),
    );
  });

  it.each(["null", "[]", '"text"', "123"])(
    "fails closed with refactor.ledger-invalid on non-object JSON line %s",
    (line) => {
      const root = freshRoot("ledger-non-object");
      writeFiles(root, {
        "eval/approvals.jsonl": `${line}\n`,
      });
      expect(() => ledgerItemsOf(root)).toThrowError(
        expect.objectContaining({
          kind: "usage",
          code: "refactor.ledger-invalid",
          message: "eval/approvals.jsonl line 1 is not a JSON object: nothing was written",
        }),
      );
    },
  );
});

describe("canonicalPrettyJson", () => {
  it("formats primitives, empty collections, and arrays with undefined turned into null", () => {
    expect(canonicalPrettyJson(null)).toBe("null\n");
    expect(canonicalPrettyJson(true)).toBe("true\n");
    expect(canonicalPrettyJson(7)).toBe("7\n");
    expect(canonicalPrettyJson("hi")).toBe('"hi"\n');
    expect(canonicalPrettyJson([])).toBe("[]\n");
    expect(canonicalPrettyJson({})).toBe("{}\n");
    expect(canonicalPrettyJson([1, undefined, { x: 2 }])).toBe(
      '[\n  1,\n  null,\n  {\n    "x": 2\n  }\n]\n',
    );
  });

  it("sorts object keys by UTF-16 code units, indents nested objects, and omits undefined properties", () => {
    const value = { b: { z: 1, a: 2 }, "2": 2, "10": 10, a: 3, drop: undefined };
    expect(canonicalPrettyJson(value)).toBe(
      '{\n  "10": 10,\n  "2": 2,\n  "a": 3,\n  "b": {\n    "a": 2,\n    "z": 1\n  }\n}\n',
    );
  });
});

describe("safe-fs", () => {
  it("refuseSymlink ignores root, outside paths, missing paths, and regular files", () => {
    const root = freshRoot("safe-refuse-ok");
    writeFiles(root, { "src/a.ts": "export const a = 1;\n" });
    expect(() => {
      refuseSymlink(root, root);
      refuseSymlink(root, join(root, "."));
      refuseSymlink(root, join(root, "..", "outside.ts"));
      refuseSymlink(root, join(root, "missing/sub/file.ts"));
      refuseSymlink(root, join(root, "src/a.ts"));
    }).not.toThrow();
  });

  it("refuseSymlink throws refactor.path-outside for leaf and ancestor symlinks", () => {
    const root = freshRoot("safe-refuse-link");
    writeFiles(root, { "real/file.ts": "x\n" });
    symlinkSync(join(root, "real/file.ts"), join(root, "leaf.ts"));
    symlinkSync(join(root, "real"), join(root, "dir-link"));
    mkdirSync(join(root, "sub"), { recursive: true });
    symlinkSync(join(root, "real/file.ts"), join(root, "sub/nested.ts"));
    symlinkSync(join(root, "real/file.ts"), join(root, "Stryker was here!"));
    mkdirSync(join(root, "Stryker was here! dir"), { recursive: true });
    symlinkSync(join(root, "real/file.ts"), join(root, "Stryker was here! dir/link.ts"));

    expect(() => {
      refuseSymlink(root, join(root, "leaf.ts"));
    }).toThrowError(
      expect.objectContaining({
        kind: "usage",
        code: "refactor.path-outside",
        message: "refusing to follow or rewrite symbolic link leaf.ts: nothing was written",
      }),
    );
    expect(() => {
      refuseSymlink(root, join(root, "dir-link/file.ts"));
    }).toThrowError(
      expect.objectContaining({
        kind: "usage",
        code: "refactor.path-outside",
        message: "refusing to follow or rewrite symbolic link dir-link: nothing was written",
      }),
    );
    expect(() => {
      refuseSymlink(root, join(root, "sub/nested.ts"));
    }).toThrowError(
      expect.objectContaining({
        kind: "usage",
        code: "refactor.path-outside",
        message: "refusing to follow or rewrite symbolic link sub/nested.ts: nothing was written",
      }),
    );
    expect(() => {
      refuseSymlink(root, join(root, "Stryker was here!"));
    }).toThrowError(
      expect.objectContaining({
        kind: "usage",
        code: "refactor.path-outside",
        message:
          "refusing to follow or rewrite symbolic link Stryker was here!: nothing was written",
      }),
    );
    expect(() => {
      refuseSymlink(root, join(root, "Stryker was here! dir/link.ts"));
    }).toThrowError(
      expect.objectContaining({
        kind: "usage",
        code: "refactor.path-outside",
        message:
          "refusing to follow or rewrite symbolic link Stryker was here! dir/link.ts: nothing was written",
      }),
    );
  });

  it("refuseSymlink ignores sibling and parent symlinks outside root", () => {
    const outer = freshRoot("safe-refuse-outside");
    mkdirSync(join(outer, "real-sub", "project"), { recursive: true });
    writeFiles(outer, { "real.ts": "x\n" });
    symlinkSync(join(outer, "real.ts"), join(outer, "real-sub", "sibling-link.ts"));
    symlinkSync(join(outer, "real-sub"), join(outer, "link-sub"));
    const root = join(outer, "link-sub", "project");

    expect(() => {
      refuseSymlink(root, join(outer, "link-sub"));
      refuseSymlink(root, join(outer, "link-sub", "sibling-link.ts"));
    }).not.toThrow();
  });

  it.skipIf(process.platform === "win32")(
    "refuseSymlink normalizes backslash separators and collapses empty and dot segments",
    () => {
      const root = freshRoot("safe-refuse-posix-sep");
      writeFiles(root, { "real/file.ts": "x\n" });
      symlinkSync(join(root, "real"), join(root, "dir"));
      mkdirSync(join(root, "holder"), { recursive: true });
      symlinkSync(join(root, "real/file.ts"), join(root, "holder/link.ts"));

      expect(() => {
        refuseSymlink(root, join(root, "dir\\file.ts"));
      }).toThrowError(
        expect.objectContaining({
          code: "refactor.path-outside",
          message: "refusing to follow or rewrite symbolic link dir: nothing was written",
        }),
      );
      expect(() => {
        refuseSymlink(root, join(root, "holder\\.\\link.ts"));
      }).toThrowError(
        expect.objectContaining({
          code: "refactor.path-outside",
          message:
            "refusing to follow or rewrite symbolic link holder/link.ts: nothing was written",
        }),
      );
      expect(() => {
        refuseSymlink(root, join(root, "holder\\\\link.ts"));
      }).toThrowError(
        expect.objectContaining({
          code: "refactor.path-outside",
          message:
            "refusing to follow or rewrite symbolic link holder/link.ts: nothing was written",
        }),
      );
    },
  );

  it("safeWalk returns sorted POSIX paths, honors skip, handles missing dirs, and refuses symlinks", () => {
    const root = freshRoot("safe-walk");
    expect(safeWalk(root, "absent")).toEqual([]);
    writeFiles(root, {
      "src/a.ts": "a",
      "src/sub/b.ts": "b",
      "src/skip/c.ts": "c",
      "Stryker was here!/d.ts": "d",
    });
    expect(safeWalk(root, ".", new Set(["skip"])).sort()).toEqual([
      "Stryker was here!/d.ts",
      "src/a.ts",
      "src/sub/b.ts",
    ]);
    expect(safeWalk(root, "", new Set(["skip"])).sort()).toEqual([
      "Stryker was here!/d.ts",
      "src/a.ts",
      "src/sub/b.ts",
    ]);
    expect(safeWalk(root, "src", new Set(["skip"])).sort()).toEqual(["src/a.ts", "src/sub/b.ts"]);
    expect(safeWalk(root, "Stryker was here!")).toEqual(["Stryker was here!/d.ts"]);

    symlinkSync(join(root, "src/sub"), join(root, "src/sub-link"));
    expect(() => safeWalk(root, "src/sub-link")).toThrowError(
      expect.objectContaining({ code: "refactor.path-outside" }),
    );

    symlinkSync(join(root, "src/a.ts"), join(root, "src/link.ts"));
    expect(() => safeWalk(root, "src")).toThrowError(
      expect.objectContaining({
        kind: "usage",
        code: "refactor.path-outside",
        message: "refusing to follow or rewrite symbolic link src/link.ts: nothing was written",
      }),
    );
  });

  it("safeCassetteFiles finds root and subdir cassettes, skips node_modules and unrelated symlinks, and refuses symlinked cassettes", () => {
    const missing = join(freshRoot("safe-cassette-none"), "nope");
    expect(safeCassetteFiles(missing)).toEqual([]);

    const root = freshRoot("safe-cassette");
    writeFiles(root, {
      "top.cassette.json": "{}",
      "other.txt": "x",
      "tests/sub/one.cassette.json": "{}",
      "tests/node_modules/ignored.cassette.json": "{}",
      "cassettes/two.cassette.json": "{}",
    });
    symlinkSync(join(root, "other.txt"), join(root, "tests/unrelated-link.txt"));
    expect(safeCassetteFiles(root)).toEqual([
      "cassettes/two.cassette.json",
      "tests/sub/one.cassette.json",
      "top.cassette.json",
    ]);

    const badRoot = freshRoot("safe-cassette-root-link");
    writeFiles(badRoot, { "real.cassette.json": "{}" });
    symlinkSync(join(badRoot, "real.cassette.json"), join(badRoot, "link.cassette.json"));
    expect(() => safeCassetteFiles(badRoot)).toThrowError(
      expect.objectContaining({ code: "refactor.path-outside" }),
    );

    const badSub = freshRoot("safe-cassette-sub-link");
    mkdirSync(join(badSub, "tests"), { recursive: true });
    writeFiles(badSub, { "real.cassette.json": "{}" });
    symlinkSync(join(badSub, "real.cassette.json"), join(badSub, "tests/link.cassette.json"));
    expect(() => safeCassetteFiles(badSub)).toThrowError(
      expect.objectContaining({ code: "refactor.path-outside" }),
    );

    const badDir = freshRoot("safe-cassette-dir-link");
    mkdirSync(join(badDir, "real"), { recursive: true });
    symlinkSync(join(badDir, "real"), join(badDir, "tests"));
    expect(() => safeCassetteFiles(badDir)).toThrowError(
      expect.objectContaining({ code: "refactor.path-outside" }),
    );
  });
});

describe("symbol-refs", () => {
  it("findTargetReferences resolves only the target class symbol and respects workspace edits", () => {
    const { root, project } = projectOf("sym-refs", {
      "src/a/shared.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "shared-agent", description: "a" })',
        "export class SharedAgent {}",
        "",
      ].join("\n"),
      "src/b/shared.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "shared-agent", description: "b" })',
        "export class SharedAgent {}",
        "",
      ].join("\n"),
      "src/a/use.ts": [
        "// SharedAgent",
        'import { SharedAgent } from "./shared.agent.js";',
        'import { viaPkg } from "./from-pkg.js";',
        'export const label = "SharedAgent";',
        "export const first = { SharedAgent };",
        "export const pkgUse = viaPkg;",
        "",
      ].join("\n"),
      "src/a/from-pkg.ts": [
        'import { SharedAgent } from "#shared";',
        "export const viaPkg = SharedAgent;",
        "",
      ].join("\n"),
      "src/a/from-virtual.ts": [
        'import { SharedAgent } from "./virtual-barrel.js";',
        "export const viaVirtual = SharedAgent;",
        "",
      ].join("\n"),
      "src/b/use.ts": [
        'import { SharedAgent } from "./shared.agent.js";',
        "export const second = SharedAgent;",
        "",
      ].join("\n"),
      "src/a/flag.ts": "export const flag = true;\n",
    });
    writeFiles(root, {
      "src/a/unlisted.ts": [
        'import { SharedAgent } from "./shared.agent.js";',
        "export const unlisted = SharedAgent;",
        "",
      ].join("\n"),
      "src/a/use.ts": [
        "// SharedAgent",
        'import { SharedAgent } from "./shared.agent.js";',
        'import { viaPkg } from "./from-pkg.js";',
        'import { viaVirtual } from "./from-virtual.js";',
        'import { unlisted } from "./unlisted.js";',
        'export const label = "SharedAgent";',
        "export const first = { SharedAgent };",
        "export const pkgUse = viaPkg;",
        "export const virtualUse = viaVirtual;",
        "export const unlistedUse = unlisted;",
        "",
      ].join("\n"),
    });
    const target = targetsOf(project).find((one) => one.file === "src/a/shared.agent.ts");
    expect(target).toBeDefined();
    if (target === undefined) return;

    const ws = new VirtualWorkspace(root);
    ws.write(
      "package.json",
      JSON.stringify({
        name: "app",
        type: "module",
        imports: { "#shared": "./src/a/shared.agent.ts" },
      }),
    );
    ws.write("src/a/virtual-barrel.ts", 'export { SharedAgent } from "./shared.agent.js";\n');
    ws.write(
      "src/a/use.ts",
      [
        "// SharedAgent",
        'import { SharedAgent } from "./shared.agent.js";',
        'import { viaPkg } from "./from-pkg.js";',
        'import { viaVirtual } from "./from-virtual.js";',
        'import { unlisted } from "./unlisted.js";',
        'export const label = "SharedAgent";',
        "export const first = { SharedAgent };",
        "export const extra = SharedAgent;",
        "export const pkgUse = viaPkg;",
        "export const virtualUse = viaVirtual;",
        "export const unlistedUse = unlisted;",
        "",
      ].join("\n"),
    );
    const readSpy = vi.spyOn(ws, "read");
    const refs = findTargetReferences(
      { ...project, files: [...project.files, "src/missing-on-disk.ts"] },
      ws,
      target,
    );
    const readPaths = readSpy.mock.calls.map(([path]) => path);
    expect(readPaths.every((path) => !path.includes("typescript/lib"))).toBe(true);
    expect(readPaths).toContain("package.json");
    expect(readPaths).toContain("src/a/virtual-barrel.ts");

    const files = [...new Set(refs.map((one) => one.file))].sort();
    expect(files).toEqual([
      "src/a/from-pkg.ts",
      "src/a/from-virtual.ts",
      "src/a/shared.agent.ts",
      "src/a/use.ts",
    ]);
    expect(refs.filter((one) => one.file === "src/a/use.ts")).toHaveLength(3);
    expect(refs.every((one) => one.end - one.start === "SharedAgent".length)).toBe(true);
    expect(refs.every((one) => one.prefixText === "" && one.suffixText === "")).toBe(true);

    const anonymousDecl = ts.factory.createClassDeclaration(
      undefined,
      undefined,
      undefined,
      undefined,
      [],
    );
    const anonTarget: ComponentTarget = { ...target, declaration: anonymousDecl };
    expect(findTargetReferences(project, ws, anonTarget)).toEqual([]);

    const flagSource = project.sourceFile("src/a/flag.ts");
    expect(flagSource).toBeDefined();
    const truePos = flagSource?.text.indexOf("true") ?? -1;
    const unrenameableDecl = {
      ...target.declaration,
      name: { getStart: () => truePos } as ts.Identifier,
    };
    const unrenameableTarget: ComponentTarget = {
      ...target,
      file: "src/a/flag.ts",
      declaration: unrenameableDecl,
    };
    expect(findTargetReferences(project, ws, unrenameableTarget)).toEqual([]);
  });

  it("findTargetReferences guards workspace prefix and passes host directory callbacks", () => {
    const outer = freshRoot("sym-refs-host");
    const root = join(outer, "proj");
    mkdirSync(join(root, "custom-types"), { recursive: true });
    writeFiles(outer, {
      "proj-other/mod.ts": "export const other = 1;\n",
      "proj/tsconfig.json": LEAN_TSCONFIG,
      "proj/src/a/shared.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "shared-agent", description: "a" })',
        "export class SharedAgent {}",
        "",
      ].join("\n"),
      "proj/src/a/use.ts": [
        'import { SharedAgent } from "./shared.agent.js";',
        'import { other } from "../../../proj-other/mod.js";',
        "export const first = [SharedAgent, other];",
        "",
      ].join("\n"),
      "proj/src/a/from-paths.ts": [
        'import { SharedAgent } from "#p";',
        "export const viaPaths = SharedAgent;",
        "",
      ].join("\n"),
    });
    const project = openProjectSource({
      root,
      files: ["src/a/shared.agent.ts", "src/a/use.ts", "src/a/from-paths.ts"],
    });
    const target = targetsOf(project).find((one) => one.file === "src/a/shared.agent.ts");
    expect(target).toBeDefined();
    if (target === undefined) return;

    const ws = new VirtualWorkspace(root);
    ws.write("other/mod.ts", "export const other = 2;\n");
    const readSpy = vi.spyOn(ws, "read");
    const refs = findTargetReferences(project, ws, target);
    expect(readSpy.mock.calls.map(([path]) => path)).not.toContain("other/mod.ts");
    expect(refs.map((one) => one.file)).toContain("src/a/shared.agent.ts");

    const pathsRefs = findTargetReferences(
      {
        ...project,
        options: {
          ...project.options,
          configFilePath: undefined,
          baseUrl: undefined,
          pathsBasePath: undefined,
          paths: { "#p": ["./src/a/shared.agent.ts"] },
        },
      },
      ws,
      target,
    );
    expect(pathsRefs.map((one) => one.file)).toContain("src/a/from-paths.ts");

    const dirsRefs = findTargetReferences(
      {
        ...project,
        options: {
          ...project.options,
          types: undefined,
          typeRoots: [join(root, "custom-types")],
        },
      },
      ws,
      target,
    );
    expect(dirsRefs.map((one) => one.file)).toContain("src/a/shared.agent.ts");
  });

  it("findAliasedImports detects aliased named, default clause, and default-as imports only when applicable", () => {
    const { root, project } = projectOf("sym-alias", {
      "src/named.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "named-agent", description: "a" })',
        "export class NamedAgent {}",
        "export const extra = 1;",
        "",
      ].join("\n"),
      "src/plain-use.ts":
        'import { NamedAgent } from "./named.agent.js";\nexport const x = NamedAgent;\n',
      "src/alias-use.ts":
        'import { extra, NamedAgent as MyNamed } from "./named.agent.js";\nexport const x = [extra, MyNamed];\n',
      "src/named-default-import.ts": 'import N from "./named.agent.js";\nexport const x = N;\n',
      "src/named-ns-import.ts": 'import * as NS from "./named.agent.js";\nexport const x = NS;\n',
      "src/named-side-effect.ts": 'import "./named.agent.js";\nexport const x = 1;\n',
      "src/named-self.agent.ts": [
        'import { Agent } from "@agboss/core";',
        'import { NamedSelfAgent as SelfAlias } from "./named-self.agent.js";',
        '@Agent({ name: "self-agent", description: "s" })',
        "export class NamedSelfAgent {}",
        "export const selfRef = SelfAlias;",
        "",
      ].join("\n"),
      "src/default-export.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "default-agent", description: "d" })',
        "export default class DefaultAgent {}",
        "export const other = 1;",
        "",
      ].join("\n"),
      "src/z-default-use.ts": 'import D from "./default-export.agent.js";\nexport const x = D;\n',
      "src/a-default-as.ts":
        'import { default as DA } from "./default-export.agent.js";\nexport const x = DA;\n',
      "src/default-named-clause.ts":
        'import { DefaultAgent } from "./default-export.agent.js";\nexport const x = DefaultAgent;\n',
      "src/default-plain-named.ts":
        'import { other as renamed } from "./default-export.agent.js";\nexport const x = renamed;\n',
      "src/other-default.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "other-default-agent", description: "o" })',
        "export class OtherDefaultAgent {}",
        "const helper = 1;",
        "export default helper;",
        "",
      ].join("\n"),
      "src/other-default-use.ts":
        'import H from "./other-default.agent.js";\nexport const x = H;\n',
      "src/reexport-assign.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "assign-agent", description: "r" })',
        "export class AssignAgent {}",
        "export default AssignAgent;",
        "",
      ].join("\n"),
      "src/assign-use.ts": 'import A from "./reexport-assign.agent.js";\nexport const x = A;\n',
      "src/unresolved.ts":
        'import Missing from "./does-not-exist.js";\nexport const x = Missing;\n',
      "src/bad-import.ts": "import x from 123;\nexport const y = x;\n",
      "src/import-dts.ts": 'import D from "./ext-decl.js";\nexport const y = D;\n',
    });
    writeFiles(root, { "src/ext-decl.d.ts": "declare const d: number;\nexport default d;\n" });
    const strictProject = {
      ...project,
      sourceFile: (path: string) => (isAbsolute(path) ? undefined : project.sourceFile(path)),
    };
    const targets = targetsOf(strictProject);
    const named = targets.find((one) => one.file === "src/named.agent.ts");
    const selfTarget = targets.find((one) => one.file === "src/named-self.agent.ts");
    const def = targets.find((one) => one.file === "src/default-export.agent.ts");
    const otherDef = targets.find((one) => one.file === "src/other-default.agent.ts");
    const assign = targets.find((one) => one.file === "src/reexport-assign.agent.ts");
    expect(named && findAliasedImports(strictProject, named)).toEqual(["src/alias-use.ts"]);
    expect(
      named &&
        findAliasedImports(
          { ...strictProject, files: [...strictProject.files, "src/missing.ts"] },
          named,
        ),
    ).toEqual(["src/alias-use.ts"]);
    expect(
      named && findAliasedImports(strictProject, { ...named, file: "src/missing.ts" }),
    ).toEqual([]);
    expect(selfTarget && findAliasedImports(strictProject, selfTarget)).toEqual([]);
    expect(def && findAliasedImports(strictProject, def)).toEqual([
      "src/a-default-as.ts",
      "src/z-default-use.ts",
    ]);
    expect(
      def &&
        findAliasedImports({ ...strictProject, files: [...strictProject.files].reverse() }, def),
    ).toEqual(["src/a-default-as.ts", "src/z-default-use.ts"]);
    expect(otherDef && findAliasedImports(strictProject, otherDef)).toEqual([]);
    expect(assign && findAliasedImports(strictProject, assign)).toEqual(["src/assign-use.ts"]);
  });

  it("findAliasedImports ignores non-string module specifiers and sibling directories sharing root prefix", () => {
    const outer = freshRoot("sym-alias-boundary");
    const root = join(outer, "proj");
    const pathsConfig = JSON.stringify({
      ...(JSON.parse(LEAN_TSCONFIG) as { compilerOptions: object }),
      compilerOptions: {
        ...(JSON.parse(LEAN_TSCONFIG) as { compilerOptions: object }).compilerOptions,
        paths: { "123": ["./src/default-export.agent.ts"] },
      },
    });
    writeFiles(outer, {
      "proj-src/default-export.agent.ts": "export default class DefaultAgent {}\n",
      "proj/tsconfig.json": pathsConfig,
      "proj/src/default-export.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "default-agent", description: "d" })',
        "export default class DefaultAgent {}",
        "",
      ].join("\n"),
      "proj/src/bad-import.ts": "import x from 123;\nexport const y = x;\n",
      "proj/src/import-sibling.ts":
        'import D from "../../proj-src/default-export.agent.js";\nexport const d = D;\n',
    });
    const project = openProjectSource({
      root,
      files: ["src/default-export.agent.ts", "src/bad-import.ts", "src/import-sibling.ts"],
    });
    const def = targetsOf(project).find((one) => one.file === "src/default-export.agent.ts");
    expect(def).toBeDefined();
    if (def === undefined) return;
    expect(findAliasedImports(project, def)).toEqual([]);
  });

  it("referencesOtherFiles ignores bare imports and detects direct and aliased references", () => {
    const { project } = projectOf("sym-other-files", {
      "src/shared.ts": [
        "export const value = 1;",
        "export default 1;",
        "declare global { interface MergedShared { a: number; } }",
        "",
      ].join("\n"),
      "src/local-decl.ts": "declare global { interface MergedShared { b: number; } }\nexport {};\n",
      "src/barrel.ts": 'export { value as aliased } from "./shared.js";\n',
      "src/used-aliased.ts":
        'import { aliased } from "./barrel.js";\nexport const out = aliased;\n',
      "src/uses-merged.ts": "export const out: MergedShared = { a: 1, b: 2 };\n",
      "src/unresolved-ref.ts":
        'import { nope } from "./no-such-file.js";\nexport const u = nope;\n',
      "src/import-only.ts": 'import defVal, { value } from "./shared.js";\nexport const out = 2;\n',
      "src/independent.ts": "export const local = 3;\n",
    });
    const other = new Set(["src/shared.ts"]);
    expect(referencesOtherFiles(project, "src/used-aliased.ts", other)).toBe(true);
    expect(referencesOtherFiles(project, "src/uses-merged.ts", other)).toBe(true);
    expect(referencesOtherFiles(project, "src/unresolved-ref.ts", other)).toBe(false);
    expect(referencesOtherFiles(project, "src/import-only.ts", other)).toBe(false);
    expect(referencesOtherFiles(project, "src/independent.ts", other)).toBe(false);
    expect(referencesOtherFiles(project, "src/missing.ts", other)).toBe(false);
  });
});

describe("#1609: importClosure", () => {
  it("follows imports and re-exports inside the project, and nothing else", () => {
    const outer = freshRoot("closure");
    const root = join(outer, "proj");
    const files = {
      "src/start.ts": [
        'import { missing } from "./no-such-file.js";',
        'import { outside } from "../../outside.js";',
        'import { value } from "./barrel.js";',
        "import odd from 123;",
        "const local = [missing, outside, value, odd];",
        "export { local };",
        "",
      ].join("\n"),
      "src/barrel.ts": 'export { value } from "./value.js";\n',
      "src/value.ts": 'import "./start.js";\nexport const value = 1;\n',
      "src/other.ts": 'import "./start.js";\n',
    };
    writeFiles(outer, { "outside.ts": "export const outside = 1;\n" });
    writeFiles(root, { "tsconfig.json": LEAN_TSCONFIG, ...files });
    const project = openProjectSource({ root, files: Object.keys(files) });

    expect([...importClosure(project, "src/start.ts")]).toEqual([
      "src/start.ts",
      "src/barrel.ts",
      "src/value.ts",
    ]);
    expect([...importClosure(project, "src/gone.ts")]).toEqual(["src/gone.ts"]);
  });
});

describe("#1609: the files that go with a removed component", () => {
  const toolOf = (name: string, more = ""): string =>
    `import { Tool } from "@agboss/core";\n${more}@Tool({ name: "${name}", description: "d" })\nexport class ${name === "refund-tool" ? "RefundTool" : "CreditTool"} {}\n`;

  const foundOf = (files: Readonly<Record<string, string>>) => {
    const { root, project } = projectOf("own-files", files);
    const targets = targetsOf(project);
    const target = targets.find((one) => one.name === "refund-tool");
    if (target === undefined) throw new Error("no refund-tool");
    return { found: { root, files: Object.keys(files), project, targets }, target };
  };

  it("its source and its own test go; a test of another component too is kept", () => {
    const { found, target } = foundOf({
      "src/refund.tool.ts": toolOf("refund-tool"),
      "src/credit.tool.ts": toolOf("credit-tool"),
      "tests/refund.tool.test.ts":
        'import { RefundTool } from "../src/refund.tool.js";\nexport const used = RefundTool;\n',
      "tests/both/refund.tool.test.ts":
        'import { RefundTool } from "../../src/refund.tool.js";\nimport { CreditTool } from "../../src/credit.tool.js";\nexport const used = [RefundTool, CreditTool];\n',
    });
    const tests = new Set(["tests/refund.tool.test.ts", "tests/both/refund.tool.test.ts"]);

    const { own, kept } = ownFiles(found, target, tests);

    expect([...own]).toEqual(["src/refund.tool.ts", "tests/refund.tool.test.ts"]);
    expect(kept).toEqual(["tests/both/refund.tool.test.ts"]);
  });

  // the component's file names a type another component's file declares for all: a test that did so would be kept
  it.each([
    ["src/kit.test.ts.d/refund.tool.ts", true],
    ["src/refund.test.mts", false],
  ])("only the end of a file's name makes it a test: %s goes: %s", (file, goes) => {
    const { found, target } = foundOf({
      [file]: toolOf("refund-tool", "export type Used = SharedCredit;\n"),
      "src/credit.tool.ts": toolOf(
        "credit-tool",
        "declare global { interface SharedCredit { a: number; } }\n",
      ),
    });

    const { own, kept } = ownFiles(found, target, new Set());

    expect([...own]).toEqual(goes ? [file] : []);
    expect(kept).toEqual(goes ? [] : [file]);
  });

  it("a file with another component in it is refused, and the refusal says what to do", () => {
    const alone = foundOf({ "src/refund.tool.ts": toolOf("refund-tool") });
    const shared = foundOf({
      "src/refund.tool.ts": `${toolOf("refund-tool")}@Tool({ name: "credit-tool" })\nexport class CreditTool {}\n@Tool({ name: "fee-tool" })\nexport class FeeTool {}\n`,
    });

    expect(() => {
      refuseSharedFile(alone.found, alone.target);
    }).not.toThrow();
    expect(() => {
      refuseSharedFile(shared.found, shared.target);
    }).toThrow(
      expect.objectContaining({
        code: "refactor.shared-file",
        message: "src/refund.tool.ts also holds credit-tool, fee-tool; nothing was written",
        advice: {
          hint: "move it to a file of its own, or pass --keep-files",
          details: { file: "src/refund.tool.ts", components: ["credit-tool", "fee-tool"] },
        },
      }) as Error,
    );
  });
});

describe("workflowScopeOf / targetsInWorkflow", () => {
  it("follows referenced bindings through barrels and helpers, stops at other workflows, and matches name or className", () => {
    const { project } = projectOf("wf-scope", {
      "src/helper.ts": "export const helper = 1;\n",
      "src/a.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "a-agent", description: "a" })',
        "export class AAgent {}",
        "",
      ].join("\n"),
      "src/b.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "b-agent", description: "b" })',
        "export class BAgent {}",
        "",
      ].join("\n"),
      "src/barrel.ts": [
        'export { helper } from "./helper.js";',
        'export { BAgent } from "./b.agent.js";',
        "",
      ].join("\n"),
      "src/a-helper.ts": [
        'import { AAgent } from "./a.agent.js";',
        "export const useA = AAgent;",
        "",
      ].join("\n"),
      "src/b.workflow.ts": [
        'import { Workflow } from "@agboss/core";',
        'import { BAgent } from "./b.agent.js";',
        '@Workflow({ name: "beta-workflow", version: "1", flow: [] })',
        "export class BetaWorkflow { ref = BAgent; }",
        "",
      ].join("\n"),
      "src/unused.ts": "export default 1;\n",
      "src/a.workflow.ts": [
        'import { Workflow } from "@agboss/core";',
        'import { helper } from "./barrel.js";',
        'import { useA } from "./a-helper.js";',
        'import { BetaWorkflow } from "./b.workflow.js";',
        'import UnusedDefault from "./unused.js";',
        'import { nope } from "./does-not-exist.js";',
        '@Workflow({ name: "alpha-workflow", version: "1", flow: [] })',
        "export class AlphaWorkflow { h = helper; a = useA; other = BetaWorkflow; missing = nope; }",
        "",
      ].join("\n"),
    });
    const all = targetsOf(project);
    const byName = workflowScopeOf(project, all, "alpha-workflow", "workflow.missing");
    expect(byName.targets.map((one) => one.file).sort()).toEqual([
      "src/a.agent.ts",
      "src/a.workflow.ts",
    ]);
    expect([...byName.files].sort()).toEqual([
      "src/a-helper.ts",
      "src/a.agent.ts",
      "src/a.workflow.ts",
      "src/helper.ts",
    ]);

    const byClass = targetsInWorkflow(project, all, "BetaWorkflow", "workflow.missing");
    expect(byClass.map((one) => one.file).sort()).toEqual(["src/b.agent.ts", "src/b.workflow.ts"]);

    const first = byName.targets[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    const ghost: ComponentTarget = {
      ...first,
      decorator: "Workflow",
      name: "ghost-wf",
      className: "GhostWf",
      file: "src/missing.ts",
    };
    let checkerReads = 0;
    const spiedProject = {
      ...project,
      get checker() {
        checkerReads += 1;
        return project.checker;
      },
    };
    const missingScope = workflowScopeOf(
      spiedProject,
      [...all, ghost],
      "ghost-wf",
      "workflow.missing",
    );
    expect(checkerReads).toBe(0);
    expect([...missingScope.files]).toEqual(["src/missing.ts"]);
    expect(missingScope.targets).toEqual([ghost]);

    expect(() => targetsInWorkflow(project, all, "alpha-workflw", "workflow.missing")).toThrowError(
      expect.objectContaining({
        kind: "usage",
        code: "workflow.missing",
        message: "no workflow of the project is named alpha-workflw",
        advice: {
          hint: 'Did you mean "alpha-workflow"?',
          details: { closest: "alpha-workflow" },
        },
      }),
    );

    expect(() =>
      targetsInWorkflow(project, all, "zzzzzzzzzzzzzzzzzzzz", "workflow.missing"),
    ).toThrowError(
      expect.objectContaining({
        kind: "usage",
        code: "workflow.missing",
        message: "no workflow of the project is named zzzzzzzzzzzzzzzzzzzz",
        advice: {},
      }),
    );
  });
});

describe("refactor: moves, transaction mode preservation, and virtual-workspace modes", () => {
  it("filters test files by importingFiles when provided", () => {
    const all = ["src/a.agent.ts", "tests/a.agent.test.ts", "other/a.agent.test.ts"];
    expect(
      moveCandidates(all, "src/a.agent.ts", "a", "agent", new Set(["tests/a.agent.test.ts"])),
    ).toEqual(["src/a.agent.ts", "tests/a.agent.test.ts"]);
    expect(moveCandidates(all, "src/a.agent.ts", "a", "agent")).toEqual(all);
  });

  it("preserves explicit file mode when applying a workspace and does not record undefined modes", () => {
    const root = freshRoot("tx-mode");
    writeFiles(root, { "script.ts": "export const v = 1;\n", "plain.ts": "export const p = 1;\n" });
    chmodSync(join(root, "script.ts"), 0o755);

    const ws = new VirtualWorkspace(root);
    ws.write("script.ts", "export const v = 2;\n", 0o755);
    ws.write("plain.ts", "export const p = 2;\n");
    ws.write("keep.ts", "first", 0o600);
    ws.write("keep.ts", "second");
    expect(ws.modeOf("keep.ts")).toBe(0o600);

    applyWorkspace(ws);
    expect(statSync(join(root, "script.ts")).mode & 0o777).toBe(0o755);
    expect(statSync(join(root, "plain.ts")).mode & 0o777).toBe(0o644);
    expect(statSync(join(root, "keep.ts")).mode & 0o777).toBe(0o600);
  });
});
