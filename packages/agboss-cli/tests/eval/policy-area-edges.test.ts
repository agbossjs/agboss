/**
 * #1466 (decision 113, ADR-0038): what is in the policy area and what the project may say of it — the patterns of
 * `policy.exclude` and `policy.include`, the blocks of gates.yaml that name them, and the decision of each path.
 */
import { describe, expect, it } from "vitest";
import { areaOf, areaSettingsOf, fail, globMatcherOf } from "../../src/eval/policy-area.js";

const failure = (run: () => unknown): { path: string; reason: string } => {
  try {
    run();
  } catch (error) {
    const found = error as { name: string; path?: string; reason?: string; message: string };
    expect(found.name).toBe("SurfaceError");
    return { path: String(found.path), reason: String(found.reason) };
  }
  throw new Error("accepted");
};

describe("a pattern", () => {
  const matches = (pattern: string, path: string): boolean => globMatcherOf(pattern, "p")(path);

  it.each([
    ["src/**", "src/a.ts", true],
    ["src/**", "src/a/b/c.ts", true],
    ["src/**", "src", false],
    ["src/**", "source/a.ts", false],
    ["src/**", "x/src/a.ts", false],
    ["*.json", "a.json", true],
    ["*.json", "a/b.json", false],
    ["*.json", "a.jsonx", false],
    ["a.b", "a.b", true],
    ["a.b", "axb", false],
    ["a+b", "a+b", true],
    ["a+b", "aab", false],
    ["a|b", "a|b", true],
    ["a|b", "a", false],
    ["^a$", "^a$", true],
    ["^a$", "a", false],
    ["**/*.cassette.json", "x.cassette.json", true],
    ["**/*.cassette.json", "a/x.cassette.json", true],
    ["**/*.cassette.json", "a/b/x.cassette.json", true],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["a/**/b", "a/x", false],
    ["a/**/b", "ab", false],
    [".env.*.local", ".env.prod.local", true],
    [".env.*.local", ".env.local", false],
    ["docs", "docs", true],
    ["docs", "docs/readme.md", true],
    ["docs", "docsx", false],
    ["docs", "x/docs", false],
  ])("%s takes %s: %s", (pattern, path, expected) => {
    expect(matches(pattern, path)).toBe(expected);
  });

  it.each([
    ["", "a pattern that is not a non-empty text"],
    [7, "a pattern that is not a non-empty text"],
    [undefined, "a pattern that is not a non-empty text"],
    ["/abs", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["a//b", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["a/", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["./a", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["a/./b", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["../a", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["a/..", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["a\\b", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["!a", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["a?", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["[ab]", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["{a,b}", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["(a)", "a pattern the policy area cannot read (only names, * and ** are allowed)"],
    ["a**", "a pattern with ** inside a name"],
    ["**a/b", "a pattern with ** inside a name"],
  ])("refuses %j: %s", (pattern, reason) => {
    expect(failure(() => globMatcherOf(pattern, "policy.exclude"))).toEqual({
      path: "policy.exclude",
      reason,
    });
  });
});

describe("the settings of gates.yaml", () => {
  it("are none for no policy, and an empty policy; the output directory is the build's", () => {
    expect(areaSettingsOf(undefined)).toEqual({});
    expect(areaSettingsOf(null)).toEqual({});
    expect(areaSettingsOf({})).toEqual({ outputDirectory: undefined });
    expect(areaSettingsOf({ build: { outputDirectory: "out" } })).toEqual({
      outputDirectory: "out",
    });
    expect(areaSettingsOf({ build: "dist" })).toEqual({ outputDirectory: undefined });
    expect(areaSettingsOf({ build: [1] })).toEqual({ outputDirectory: undefined });
    expect(areaSettingsOf({ build: null })).toEqual({ outputDirectory: undefined });
  });

  it("are the policy block's exclude and include, with the output directory beside them", () => {
    expect(
      areaSettingsOf({
        policy: { exclude: ["a"], include: ["b"] },
        build: { outputDirectory: "o" },
      }),
    ).toEqual({ exclude: ["a"], include: ["b"], outputDirectory: "o" });
    expect(areaSettingsOf({ policy: null })).toEqual({ outputDirectory: undefined });
    expect(areaSettingsOf({ policy: {} })).toEqual({
      exclude: undefined,
      include: undefined,
      outputDirectory: undefined,
    });
  });

  it.each([
    ["a policy that is a text", "x", "gates.yaml", "a policy that is not a map"],
    ["a policy that is a list", [1], "gates.yaml", "a policy that is not a map"],
    ["a policy that is a number", 3, "gates.yaml", "a policy that is not a map"],
    ["a policy block that is a text", { policy: "x" }, "policy", "a block that is not a map"],
    ["a policy block that is a list", { policy: [1] }, "policy", "a block that is not a map"],
    [
      "a line of the policy block nobody reads",
      { policy: { exclude: [], other: 1 } },
      "policy",
      "a line the policy area does not know",
    ],
  ])("refuse %s", (_name, gates, path, reason) => {
    expect(failure(() => areaSettingsOf(gates))).toEqual({ path, reason });
  });
});

describe("the policy area of a project", () => {
  const area = (gates: unknown = {}) => areaOf("/p", gates);

  it("holds what is outside the code, the tests, the suites, the ledger, the registry and the ephemeral", () => {
    const { isIn } = area();

    for (const path of [
      "package.json",
      "README.md",
      "scripts/check.mjs",
      ".github/workflows/ci.yml",
      "docs/a.md",
      "eval/other.json",
      "eval/labels-not/a",
    ])
      expect(isIn(path), path).toBe(true);
    for (const path of [
      "src/a.ts",
      "tests/a.test.ts",
      "eval-suites/a.ts",
      "signers.jsonl",
      "eval/approvals.jsonl",
      "eval/labels/a.json",
      "node_modules/x/y.js",
      ".agboss/db.sqlite",
      "coverage/index.html",
      "__cassettes__/a.json",
      "a/b.cassette.json",
      "a/b.tool-cassette.json",
      "dist/a.js",
      ".env",
      ".env.local",
      ".env.prod.local",
    ])
      expect(isIn(path), path).toBe(false);
  });

  it("never holds .git, however it is asked, and always holds the gate policy and the configs of the toolchain", () => {
    const { isIn } = area({ policy: { include: [".git/**", "**"] } });

    expect(isIn(".git")).toBe(false);
    expect(isIn(".git/config")).toBe(false);
    expect(isIn(".gitignore")).toBe(true);
    const wide = area();
    expect(wide.isIn("gates.yaml")).toBe(true);
    expect(wide.isIn("gates.yml")).toBe(true);
    expect(wide.isIn("vitest.config.ts")).toBe(true);
    expect(wide.isIn("tests/vitest.workspace.ts")).toBe(true);
    expect(wide.isIn("a/vite.config.mjs")).toBe(true);
    expect(wide.isIn("eslint.config.js")).toBe(true);
    expect(wide.isIn("tsconfig.json")).toBe(true);
    expect(wide.isIn("src/tsconfig.build.json")).toBe(true);
  });

  it("takes a toolchain config for what its name says, wherever it is (under tests/, which is otherwise out)", () => {
    const { isIn } = area();

    for (const name of [
      "vitest.config.ts",
      "vitest.workspace.mts",
      "vite.config.js",
      "eslint.config.mjs",
      "tsconfig.json",
      "tsconfig.build.json",
      "tsconfig.app.test.json",
    ])
      expect(isIn(`tests/${name}`), name).toBe(true);
    for (const name of [
      "vitest.config",
      "vitest.config.",
      "xvitest.config.ts",
      "vitest.configx",
      "vitest.other.ts",
      "vite.conf.js",
      "eslint.json",
      "tsconfig",
      "tsconfig.json.bak",
      "tsconfig.",
      "xtsconfig.json",
      "tsconfigx.json",
      "my-tsconfig.json",
    ])
      expect(isIn(`tests/${name}`), name).toBe(false);
  });

  it("does not hold a toolchain config under installed packages or the build's output", () => {
    const { isIn } = area();

    expect(isIn("node_modules/x/tsconfig.json")).toBe(false);
    expect(isIn("dist/tsconfig.json")).toBe(false);
    expect(isIn("coverage/vitest.config.ts")).toBe(false);
    expect(isIn(".agboss/tsconfig.json")).toBe(false);
  });

  it("is widened by policy.include and narrowed by policy.exclude", () => {
    const included = area({ policy: { include: ["tests/setup.ts"] } });
    const excluded = area({ policy: { exclude: ["docs/**", "*.md"] } });

    expect(included.isIn("tests/setup.ts")).toBe(true);
    expect(included.isIn("tests/other.ts")).toBe(false);
    expect(included.hasInclude).toBe(true);
    expect(included.isForced("tests/setup.ts")).toBe(true);
    expect(included.isForced("package.json")).toBe(false);
    expect(excluded.isIn("docs/a.html")).toBe(false);
    expect(excluded.isIn("README.md")).toBe(false);
    expect(excluded.isIn("a/README.md")).toBe(true);
    expect(area().hasInclude).toBe(false);
    expect(area({ policy: { include: [] } }).hasInclude).toBe(false);
    expect(area().isForced("tests/setup.ts")).toBe(false);
  });

  it("refuses an exclude that would take out what the gate rests on, naming policy.exclude", () => {
    for (const pattern of [
      "gates.yaml",
      "gates.y*",
      ".github",
      ".github/**",
      "scripts/**",
      "package*.json",
      "*.lock",
      "pnpm-lock.yaml",
      "**",
      "bun.lock*",
    ])
      expect(
        failure(() => area({ policy: { exclude: [pattern] } })),
        pattern,
      ).toEqual({
        path: "policy.exclude",
        reason: "a pattern that takes out the gate policy, CI, scripts, the manifest or a lockfile",
      });
    expect(() => area({ policy: { exclude: ["docs/**", "*.md"] } })).not.toThrow();
  });

  it("refuses an exclude or include that is not a list, naming which", () => {
    expect(failure(() => area({ policy: { exclude: "docs" } }))).toEqual({
      path: "policy.exclude",
      reason: "a list that is not a list",
    });
    expect(failure(() => area({ policy: { include: { a: 1 } } }))).toEqual({
      path: "policy.include",
      reason: "a list that is not a list",
    });
    expect(failure(() => area({ policy: { include: [""] } })).path).toBe("policy.include");
    expect(failure(() => area({ policy: { exclude: [""] } })).path).toBe("policy.exclude");
  });

  it("is the build's output folder: dist unless gates.yaml says otherwise, inside the project", () => {
    expect(area().isOutput("dist")).toBe(true);
    expect(area().isOutput("dist/a.js")).toBe(true);
    expect(area().isOutput("distinct/a.js")).toBe(false);
    expect(area().isIn("dist/a.js")).toBe(false);

    const custom = area({ build: { outputDirectory: "out/web" } });
    expect(custom.isOutput("out/web/a.js")).toBe(true);
    expect(custom.isOutput("out/web")).toBe(true);
    expect(custom.isOutput("dist/a.js")).toBe(false);
    expect(custom.isIn("out/web/a.js")).toBe(false);
    expect(custom.isIn("dist/a.js")).toBe(true);
    expect(area({ build: { outputDirectory: "..odd" } }).isOutput("..odd/a.js")).toBe(true);
  });

  it.each([
    [
      "a directory that is not text",
      { build: { outputDirectory: 7 } },
      "build.outputDirectory",
      "a directory that is not text",
    ],
    [
      "a place outside the project",
      { build: { outputDirectory: "../out" } },
      "build.outputDirectory",
      "a path outside the project",
    ],
    [
      "the project itself",
      { build: { outputDirectory: "." } },
      "build.outputDirectory",
      "a path outside the project",
    ],
    [
      "a path from the root",
      { build: { outputDirectory: "/out" } },
      "build.outputDirectory",
      "a path outside the project",
    ],
    [
      "the parent",
      { build: { outputDirectory: ".." } },
      "build.outputDirectory",
      "a path outside the project",
    ],
  ])("refuses %s as the output folder", (_name, gates, path, reason) => {
    expect(failure(() => areaOf("/p/q", gates))).toEqual({ path, reason });
  });

  it("is output where installed packages, the framework's folder, coverage or the build are — a file of that name is not", () => {
    const { isOutput } = area();

    for (const path of [
      "node_modules",
      "a/node_modules/b",
      "node_modules/x",
      ".agboss",
      ".agboss/a",
      "coverage",
      "coverage/a",
    ])
      expect(isOutput(path), path).toBe(true);
    for (const path of [
      "src",
      "node_modules_x",
      "a/b",
      ".agbossx",
      "coverage-report",
      "mycoverage",
    ])
      expect(isOutput(path), path).toBe(false);
  });

  it("knows a secrets file by its name at the root: .env, .env.local, .env.<x>.local", () => {
    const { isSecret } = area();

    expect(isSecret(".env")).toBe(true);
    expect(isSecret(".env.local")).toBe(true);
    expect(isSecret(".env.staging.local")).toBe(true);
    expect(isSecret(".env.staging")).toBe(false);
    expect(isSecret("a/.env")).toBe(false);
    expect(isSecret("env")).toBe(false);
  });

  it("fails with the path and the reason it is given", () => {
    expect(fail("a", "b")).toMatchObject({ path: "a", reason: "b" });
  });
});
