/**
 * #1466 decision 39: the project's scripts are protected whole, so no way a script can reach what the gate
 * runs (npx, node, other package managers, flags, `&&` chains, deep chains, workspaces) stays outside the hash.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { policySurfaceOf } from "../../src/eval/project-policy.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(
  scripts: Record<string, string>,
  extra: Record<string, unknown> = {},
  children: Record<string, Record<string, string>> = {},
): string {
  const root = mkdtempSync(join(tmpdir(), "policy-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts, ...extra }));
  for (const [dir, childScripts] of Object.entries(children)) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "package.json"), JSON.stringify({ scripts: childScripts }));
  }
  return root;
}

const hashOf = (root: string): string => policySurfaceOf(root, {}).hash;

describe("the project policy's scripts", () => {
  const base = { test: "vitest run", build: "tsc", check: "npx tsc --noEmit" };

  it.each([
    ["an npx script", { ...base, check: "npx tsc --noEmit --strict" }],
    ["a script the test script reaches by node", { ...base, test: "node scripts/x.js && vitest" }],
    [
      "a script reached by pnpm with flags",
      { ...base, test: "pnpm -r --filter app run check", check: "echo ok" },
    ],
    ["an unrelated script", { ...base, lint: "eslint ." }],
  ])("a change of %s moves the hash", (_name, changed) => {
    expect(hashOf(project(changed))).not.toBe(hashOf(project(base)));
  });

  it("a script deeper than any depth cap is still covered", () => {
    const chain = (end: string): Record<string, string> => {
      const out: Record<string, string> = { test: "npm run s0" };
      for (let at = 0; at < 20; at += 1)
        out[`s${String(at)}`] = at === 19 ? end : `npm run s${String(at + 1)}`;
      return out;
    };
    expect(hashOf(project(chain("echo a")))).not.toBe(hashOf(project(chain("echo b"))));
  });

  it("a workspace's scripts are covered", () => {
    const one = project(base, { workspaces: ["packages/*"] }, { "packages/a": { test: "vitest" } });
    const two = project(base, { workspaces: ["packages/*"] }, { "packages/a": { test: "true" } });
    expect(hashOf(one)).not.toBe(hashOf(two));
  });

  it("a workspace pattern it cannot resolve fails closed", () => {
    const root = project(base, { workspaces: ["**/pkg-{a,b}"] });
    expect(() => policySurfaceOf(root, {})).toThrow(/eval\.surface-uncanonical/);
  });

  it("a pnpm workspace's scripts are covered", () => {
    const make = (body: string): string => {
      const root = project(base, {}, { "packages/a": { test: body } });
      writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
      return root;
    };
    expect(hashOf(make("vitest"))).not.toBe(hashOf(make("true")));
  });

  it("a workspace manifest it cannot read fails closed", () => {
    const root = project(base);
    writeFileSync(join(root, "pnpm-workspace.yaml"), "catalog: {}\n");
    expect(() => policySurfaceOf(root, {})).toThrow(/eval\.surface-uncanonical/);
  });

  it("a symbolic link among the workspaces fails closed", () => {
    const root = project(base, { workspaces: ["packages/*"] }, { "elsewhere/a": { test: "x" } });
    mkdirSync(join(root, "packages"), { recursive: true });
    symlinkSync(join(root, "elsewhere", "a"), join(root, "packages", "a"));
    expect(() => policySurfaceOf(root, {})).toThrow(/eval\.surface-uncanonical/);
  });
});
