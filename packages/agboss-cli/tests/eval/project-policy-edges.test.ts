/**
 * #1466 (decision 113, ADR-0038): the gates.yaml the policy reads, the compiler options of the project's tsconfig, and the notice
 * of a test runner's setup files nothing protects — at their edges.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compilerOptionsOf,
  gatesOf,
  runnerBoundaryWarningOf,
} from "../../src/eval/project-policy.js";

const project = (files: Record<string, string> = {}): string => {
  const root = mkdtempSync(join(tmpdir(), "agboss-project-policy-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};

describe("gates.yaml as the policy reads it", () => {
  it("is none for a project with none, the parsed map for gates.yaml or gates.yml, and gates.yaml first", () => {
    expect(gatesOf(project())).toBeUndefined();
    expect(gatesOf(project({ "gates.yaml": "signing: { mode: none }\n" }))).toEqual({
      signing: { mode: "none" },
    });
    expect(gatesOf(project({ "gates.yml": "signing: { mode: ssh-key }\n" }))).toEqual({
      signing: { mode: "ssh-key" },
    });
    expect(
      gatesOf(
        project({
          "gates.yaml": "signing: { mode: none }\n",
          "gates.yml": "signing: { mode: hardware }\n",
        }),
      ),
    ).toEqual({ signing: { mode: "none" } });
  });

  it("is refused as a policy that is not valid YAML, naming gates.yaml", () => {
    const root = project({ "gates.yaml": "signing: [unclosed\n" });

    expect(() => gatesOf(root)).toThrow(
      expect.objectContaining({
        name: "SurfaceError",
        path: "gates.yaml",
        reason: "a policy that is not valid YAML",
      }),
    );
  });
});

describe("the compiler options of a project", () => {
  it("are none where there is no tsconfig.json, or one that cannot be read", () => {
    expect(compilerOptionsOf(project())).toBeUndefined();
    const unreadable = project();
    mkdirSync(join(unreadable, "tsconfig.json"));
    expect(compilerOptionsOf(unreadable)).toBeUndefined();
  });

  it("are the options of the file with its extends chain resolved", () => {
    const root = project({
      "base.json": JSON.stringify({ compilerOptions: { strict: true, target: "ES2020" } }),
      "tsconfig.json": JSON.stringify({
        extends: "./base.json",
        compilerOptions: { target: "ES2022" },
      }),
    });

    expect(compilerOptionsOf(root)).toMatchObject({ strict: true });
    expect(compilerOptionsOf(root)?.target).toBe(9); // ts.ScriptTarget.ES2022
    expect(compilerOptionsOf(project({ "tsconfig.json": "{}" }))).toBeDefined();
  });
});

describe("the notice of a runner's setup files nothing protects", () => {
  const NOTICE =
    "policy area: setup files a test runner loads from tests/ (setupFiles, globalSetup) are not protected unless named in policy.include (ADR-0038)";
  const warn = (names: string[], gates: unknown = undefined): string | undefined => {
    const root = project(Object.fromEntries(names.map((name) => [name, ""])));
    return runnerBoundaryWarningOf(root, gates);
  };

  it.each([
    "vitest.config.ts",
    "vitest.config.mts",
    "vitest.workspace.ts",
    "vite.config.js",
    "vite.config.mjs",
  ])("is given where there is a %s and no policy.include", (name) => {
    expect(warn([name])).toBe(NOTICE);
  });

  it.each([
    "xvitest.config.ts",
    "vitest.config",
    "vitest.config.",
    "vitest.configs.ts",
    "vite.conf.js",
    "myvite.config.js",
    "vitest.other.ts",
    "tsconfig.json",
  ])("is not given for %s: not a runner's config", (name) => {
    expect(warn([name])).toBeUndefined();
  });

  it("is not given for a config in a folder below: only the project's own files are looked at", () => {
    expect(warn(["tests/vitest.config.ts"])).toBeUndefined();
  });

  it("is not given where policy.include names something, and is where it names nothing or is no list", () => {
    expect(warn(["vitest.config.ts"], { policy: { include: ["tests/setup.ts"] } })).toBeUndefined();
    expect(warn(["vitest.config.ts"], { policy: { include: [] } })).toBe(NOTICE);
    expect(warn(["vitest.config.ts"], { policy: { include: "tests/setup.ts" } })).toBe(NOTICE);
    expect(warn(["vitest.config.ts"], { policy: {} })).toBe(NOTICE);
    expect(warn(["vitest.config.ts"], { policy: null })).toBe(NOTICE);
  });

  it("is not given for a folder that cannot be read", () => {
    expect(
      runnerBoundaryWarningOf(join(tmpdir(), "agboss-no-such-folder-xyz"), undefined),
    ).toBeUndefined();
  });
});
