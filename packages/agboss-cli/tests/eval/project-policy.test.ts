/**
 * #1466 decision 113 (ADR-0038): the project's policy is a fail-closed digest of its files — everything
 * outside src/, tests/, the suites and the ephemeral. Nothing is parsed as JavaScript.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SurfaceError } from "@agboss/core/internal";
import { policySurfaceOf } from "../../src/eval/project-policy.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "policy-"));
  roots.push(root);
  for (const [path, text] of Object.entries({ "package.json": "{}", ...files }))
    put(root, path, text);
  return root;
}

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

const surfaceOf = (root: string) => policySurfaceOf(root, {});
const hashOf = (root: string): string => surfaceOf(root).hash;
const filesOf = (root: string): string[] =>
  Object.keys(surfaceOf(root).parts)
    .filter((name) => name.startsWith("file:"))
    .map((name) => name.slice(5));

/** Whether changing `path` to `text` moves the policy hash. */
function moves(root: string, path: string, text: string): boolean {
  const before = hashOf(root);
  put(root, path, text);
  return hashOf(root) !== before;
}

describe("what is in the policy area", () => {
  it.each([
    "vitest.config.ts",
    "vite.config.mjs",
    "tsconfig.json",
    "eslint.config.js",
    "package.json",
    "package-lock.json",
    "scripts/check.mjs",
    ".github/workflows/ci.yml",
    "setup/vitest.setup.ts",
    ".npmrc",
    "README.md",
  ])("a change of %s moves the hash", (path) => {
    const root = project({ [path]: "one" });
    expect(moves(root, path, "two")).toBe(true);
  });

  it("a new file anywhere outside the excluded folders moves it", () => {
    expect(moves(project(), "vitest.config.mts", "export default {};")).toBe(true);
  });

  it("the paths are listed: a part per file, by POSIX path", () => {
    const root = project({ "scripts/a/b.mjs": "x", "vitest.config.ts": "y" });
    expect(filesOf(root)).toEqual(["package.json", "scripts/a/b.mjs", "vitest.config.ts"]);
  });

  it("line endings of a text file do not move it, the bytes of a binary one do", () => {
    const root = project({ "a.txt": "one\ntwo\n", "b.bin": "x\0\r\ny" });
    expect(moves(root, "a.txt", "one\r\ntwo\r\n")).toBe(false);
    expect(moves(root, "b.bin", "x\0\ny")).toBe(true);
  });
});

describe("what is not", () => {
  it.each([
    "src/app.ts",
    "tests/a.test.ts",
    "eval-suites/a.eval-suite.ts",
    "eval-suites/baselines/a.baseline.json",
    "signers.jsonl",
    "eval/approvals.jsonl",
    "eval/labels/a.jsonl",
    "node_modules/x/index.js",
    ".agboss/types.d.ts",
    "dist/index.js",
    "coverage/lcov.info",
    ".env",
    ".env.local",
    ".env.test.local",
    "__cassettes__/a.json",
    "tests/x/a.cassette.json",
    "deep/er/a.tool-cassette.json",
    "a.cassette.json",
  ])("%s is outside it", (path) => {
    const root = project({ [path]: "one" });
    expect(moves(root, path, "two")).toBe(false);
  });

  it("the build's output folder from gates.yaml is outside it", () => {
    const root = project({
      "gates.yaml": "build:\n  command: tsc\n  outputDirectory: out\n",
      "out/a.js": "1",
      "dist/a.js": "1",
    });
    expect(moves(root, "out/a.js", "2")).toBe(false);
    expect(moves(root, "dist/a.js", "2")).toBe(true);
  });

  it("the ledger, the registry and the baselines the options name are outside it", () => {
    const root = project({
      "mine/ledger.jsonl": "1",
      "mine/reg.jsonl": "1",
      "mine/base/a.json": "1",
    });
    const options = {
      excluded: [
        join(root, "mine", "ledger.jsonl"),
        join(root, "mine", "reg.jsonl"),
        join(root, "mine", "base"),
      ],
    };
    const before = policySurfaceOf(root, {}, options).hash;
    for (const path of ["mine/ledger.jsonl", "mine/reg.jsonl", "mine/base/a.json"])
      put(root, path, "2");
    expect(policySurfaceOf(root, {}, options).hash).toBe(before);
    expect(hashOf(root)).not.toBe(before);
  });
});

describe("the signed settings of gates.yaml", () => {
  it("policy.exclude takes a path out, policy.include forces one in", () => {
    const root = project({
      "gates.yaml":
        "policy:\n  exclude: ['docs/**', 'README.md', 'packages/*/src/**']\n  include: ['tests/setup.ts']\n",
      "docs/a/b.md": "1",
      "README.md": "1",
      "packages/a/src/x.ts": "1",
      "packages/a/package.json": "1",
      "tests/setup.ts": "1",
      "tests/other.test.ts": "1",
    });
    expect(moves(root, "docs/a/b.md", "2")).toBe(false);
    expect(moves(root, "README.md", "2")).toBe(false);
    expect(moves(root, "packages/a/src/x.ts", "2")).toBe(false);
    expect(moves(root, "packages/a/package.json", "2")).toBe(true);
    expect(moves(root, "tests/setup.ts", "2")).toBe(true);
    expect(moves(root, "tests/other.test.ts", "2")).toBe(false);
  });

  it("changing policy.* moves the hash", () => {
    const root = project({ "gates.yaml": "policy:\n  exclude: ['docs/**']\n" });
    expect(moves(root, "gates.yaml", "policy:\n  exclude: ['docs/**', 'scripts/**']\n")).toBe(true);
  });

  it("gates.yaml and gates.yml cannot be excluded, nor can .git be included", () => {
    const root = project({
      "gates.yaml": "policy:\n  exclude: ['gates.yaml', 'gates.yml', '**']\n",
      "gates.yml": "a: 1\n",
    });
    expect(filesOf(root)).toContain("gates.yaml");
    expect(filesOf(root)).toContain("gates.yml");
    expect(moves(root, "gates.yml", "a: 2\n")).toBe(true);
  });

  it.each([
    ["a pattern that is not text", "policy:\n  exclude: [1]\n"],
    ["a list that is not a list", "policy:\n  exclude: docs\n"],
    ["an absolute pattern", "policy:\n  include: ['/etc/**']\n"],
    ["a pattern out of the project", "policy:\n  exclude: ['../x']\n"],
    ["a pattern with a class", "policy:\n  exclude: ['a/[ab]']\n"],
    ["an unknown line", "policy:\n  exlude: ['a']\n"],
    ["a block that is not a map", "policy: [a]\n"],
    ["an output folder outside the project", "build:\n  command: x\n  outputDirectory: ../out\n"],
    ["a policy that is not YAML", "a: [\n"],
  ])("%s fails closed", (_name, gates) => {
    expect(() => surfaceOf(project({ "gates.yaml": gates }))).toThrow(SurfaceError);
  });
});

describe("links and git", () => {
  it("a symbolic link in the policy area fails closed, one in an excluded folder does not", () => {
    const root = project({ "scripts/a.mjs": "1", "target.txt": "x" });
    symlinkSync(join(root, "target.txt"), join(root, "scripts", "link"));
    expect(() => surfaceOf(root)).toThrow(SurfaceError);
    const other = project({ "target.txt": "x" });
    mkdirSync(join(other, "src"));
    symlinkSync(join(other, "target.txt"), join(other, "src", "link"));
    mkdirSync(join(other, "node_modules"));
    symlinkSync(join(other, "target.txt"), join(other, "node_modules", "link"));
    expect(() => surfaceOf(other)).not.toThrow();
  });

  it("a link to a folder fails closed too", () => {
    const root = project({ "real/a.txt": "1" });
    symlinkSync(join(root, "real"), join(root, "alias"));
    expect(() => surfaceOf(root)).toThrow(SurfaceError);
  });

  const git = (root: string, ...args: string[]): void => {
    execFileSync("git", args, { cwd: root, stdio: "ignore" });
  };

  it("in git: tracked and untracked files count, ignored ones do not", () => {
    const root = project({
      ".gitignore": "ignored.txt\n",
      "vitest.config.ts": "1",
      "ignored.txt": "1",
    });
    git(root, "init", "-q");
    git(root, "add", "package.json", ".gitignore", "vitest.config.ts");
    expect(filesOf(root)).toEqual([".gitignore", "package.json", "vitest.config.ts"]);
    // an untracked new config is in at once
    expect(moves(root, "vitest.config.mts", "x")).toBe(true);
    expect(moves(root, "ignored.txt", "2")).toBe(false);
  });

  it("in git: a tracked file removed from the working tree is gone from the map", () => {
    const root = project({ "a.txt": "1" });
    git(root, "init", "-q");
    git(root, "add", "-A");
    const before = hashOf(root);
    rmSync(join(root, "a.txt"));
    expect(hashOf(root)).not.toBe(before);
  });

  it.each([
    "node_modules/x/index.js",
    "packages/a/node_modules/x.js",
    ".agboss/x.ts",
    "dist/x.js",
    "coverage/x.js",
  ])("a tracked file at %s fails closed unless policy.include names it", (path) => {
    const root = project({ [path]: "1" });
    git(root, "init", "-q");
    git(root, "add", "-f", "-A");
    expect(() => surfaceOf(root)).toThrow(SurfaceError);
    put(root, "gates.yaml", `policy:\n  include: ['${path}']\n`);
    git(root, "add", "-f", "gates.yaml");
    expect(filesOf(root)).toContain(path);
  });

  it("an untracked install output is left out", () => {
    const root = project({ "node_modules/x/index.js": "1", ".gitignore": "" });
    git(root, "init", "-q");
    expect(filesOf(root)).not.toContain("node_modules/x/index.js");
  });

  it("a git in node_modules/.bin is never run", () => {
    const root = project({ "a.txt": "1" });
    git(root, "init", "-q");
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".bin", "git"), "#!/bin/sh\necho planted\nexit 1\n", {
      mode: 0o755,
    });
    const before = process.env.PATH;
    process.env.PATH = `${join(root, "node_modules", ".bin")}:${before ?? ""}`;
    try {
      expect(filesOf(root)).toContain("a.txt");
    } finally {
      process.env.PATH = before;
    }
  });
});
