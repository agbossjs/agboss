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
import {
  gatesOf,
  policySurfaceOf,
  runnerBoundaryWarningOf,
} from "../../src/eval/project-policy.js";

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

  it("the raw bytes are hashed: any line ending moves it (CRLF churn is .gitattributes' job)", () => {
    const root = project({ "a.txt": "one\ntwo\n", "b.bin": "x\0\r\ny" });
    expect(moves(root, "a.txt", "one\r\ntwo\r\n")).toBe(true);
    expect(moves(root, "a.txt", "one\rtwo\r")).toBe(true);
    expect(moves(root, "b.bin", "x\0\ny")).toBe(true);
  });

  it.each([
    "src/vitest.config.ts",
    "tests/vitest.workspace.ts",
    "src/deep/vite.config.mjs",
    "tests/eslint.config.js",
    "src/tsconfig.json",
    "tests/tsconfig.build.json",
  ])("a runner or bundler config is in the area wherever it is: %s", (path) => {
    const root = project({ [path]: "one" });
    expect(filesOf(root)).toContain(path);
    expect(moves(root, path, "two")).toBe(true);
  });

  it("a pinned config cannot be taken out by policy.exclude", () => {
    const root = project({
      "gates.yaml": "policy:\n  exclude: ['**/vitest.config.ts', 'src/**']\n",
      "src/vitest.config.ts": "1",
      "src/a.ts": "1",
    });
    expect(filesOf(root)).toContain("src/vitest.config.ts");
    expect(filesOf(root)).not.toContain("src/a.ts");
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

  it("an untracked .env, .env.local and .env.*.local are outside it", () => {
    for (const path of [".env", ".env.local", ".env.test.local"]) {
      const root = project({ [path]: "one" });
      expect(moves(root, path, "two")).toBe(false);
    }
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
    expect(moves(root, "gates.yaml", "policy:\n  exclude: ['docs/**', 'tmp/**']\n")).toBe(true);
  });

  it("changing supplyChain moves the hash: an exception for an unverified package is a signed line (#1485)", () => {
    const root = project({ "gates.yaml": "supplyChain:\n  allowUnverifiedPackages: []\n" });
    const line = "- { packageName: '@agboss/core', reason: a mirror strips bundles }";
    expect(
      moves(root, "gates.yaml", `supplyChain:\n  allowUnverifiedPackages:\n    ${line}\n`),
    ).toBe(true);
    expect(moves(root, "package-lock.json", '{"lockfileVersion":3,"packages":{}}')).toBe(true);
  });

  it("gates.yaml and gates.yml cannot be excluded (refused), nor can .git be included", () => {
    for (const pattern of ["gates.yaml", "gates.yml"])
      expect(() =>
        surfaceOf(project({ "gates.yaml": `policy:\n  exclude: ['${pattern}']\n` })),
      ).toThrow(SurfaceError);
    const root = project({
      "gates.yaml": "policy:\n  include: ['.git/**']\n",
      "gates.yml": "a: 1\n",
    });
    expect(filesOf(root).some((one) => one.startsWith(".git/"))).toBe(false);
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

describe("a path an option names is not left out", () => {
  it("a file in the area stays in whatever --baseline-dir, --ledger or --signers say", () => {
    // there is no option-based exclusion: only the default locations are out, a non-default one is declared in gates.yaml
    const root = project({ ".github/workflows/ci.yml": "1", "mine/ledger.jsonl": "1" });
    expect(moves(root, ".github/workflows/ci.yml", "2")).toBe(true);
    expect(moves(root, "mine/ledger.jsonl", "2")).toBe(true);
  });

  it("policy.exclude takes a non-default ledger out", () => {
    const root = project({
      "gates.yaml": "policy:\n  exclude: ['mine/**']\n",
      "mine/ledger.jsonl": "1",
    });
    expect(moves(root, "mine/ledger.jsonl", "2")).toBe(false);
  });

  it.each([
    "**",
    "*",
    ".github",
    ".github/**",
    "scripts",
    "scripts/**",
    "package.json",
    "*.json",
    "package-lock.json",
    "yarn.lock",
    "gates.yaml",
    "*.yaml",
  ])("policy.exclude may not take out %s", (pattern) => {
    const root = project({ "gates.yaml": `policy:\n  exclude: ['${pattern}']\n` });
    expect(() => surfaceOf(root)).toThrow(SurfaceError);
  });
});

describe("the boundary warning", () => {
  it("a runner config and no policy.include: a warning naming the boundary", () => {
    const root = project({ "vitest.config.ts": "1" });
    expect(runnerBoundaryWarningOf(root, undefined)).toMatch(
      /setup files.*tests\/.*policy\.include/u,
    );
  });
  it("no runner config, or a policy.include: none", () => {
    expect(runnerBoundaryWarningOf(project(), undefined)).toBeUndefined();
    const root = project({
      "vitest.config.ts": "1",
      "gates.yaml": "policy:\n  include: ['tests/setup.ts']\n",
    });
    expect(runnerBoundaryWarningOf(root, gatesOf(root))).toBeUndefined();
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

  it.each([".env", ".env.local", ".env.test.local"])(
    "a tracked %s fails closed, an untracked one is left out",
    (path) => {
      const root = project({ [path]: "SECRET=1" });
      git(root, "init", "-q");
      expect(filesOf(root)).not.toContain(path);
      git(root, "add", "-f", path);
      expect(() => surfaceOf(root)).toThrow(/secrets file tracked in git/u);
    },
  );

  describe("a monorepo: the ancestors up to the git top-level", () => {
    const repo = (): string => {
      const top = project({ "tsconfig.base.json": "1", ".npmrc": "a=1", "pkg/package.json": "{}" });
      put(top, "package-lock.json", "1");
      put(top, "other/x.json", "1");
      put(top, "pkg/sub/package.json", "{}");
      git(top, "init", "-q");
      git(top, "add", "-A");
      return top;
    };

    it("every file directly in each ancestor is in, by its path from the project", () => {
      const top = repo();
      expect(filesOf(join(top, "pkg", "sub"))).toEqual([
        "../../.npmrc",
        "../../package-lock.json",
        "../../package.json",
        "../../tsconfig.base.json",
        "../package.json",
        "package.json",
      ]);
      expect(filesOf(top).some((one) => one.startsWith(".."))).toBe(false);
    });

    it("a change in an ancestor file moves the hash, one in a sibling folder does not", () => {
      const top = repo();
      const sub = join(top, "pkg", "sub");
      expect(moves(sub, "../../tsconfig.base.json", "2")).toBe(true);
      expect(moves(sub, "../../other/x.json", "2")).toBe(false);
    });

    it("a symbolic link in an ancestor fails closed", () => {
      const top = repo();
      symlinkSync("tsconfig.base.json", join(top, "linked.json"));
      expect(() => surfaceOf(join(top, "pkg", "sub"))).toThrow(SurfaceError);
    });

    it("a tracked .env in an ancestor fails closed", () => {
      const top = repo();
      put(top, ".env", "S=1");
      git(top, "add", "-f", ".env");
      expect(() => surfaceOf(join(top, "pkg", "sub"))).toThrow(/secrets file tracked/u);
    });
  });

  it("outside git the scan stops at the project root", () => {
    const top = project({ "tsconfig.base.json": "1", "pkg/package.json": "{}" });
    expect(filesOf(join(top, "pkg"))).toEqual(["package.json"]);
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
