/**
 * #863, #1467: which lockfiles a project's runtime identity reads and how they become one digest — every kind of lockfile, the
 * ones above the project up to the top of its repository (never above), and one lockfile's digest being its text's own.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { runtimeIdentityOf } from "../../src/eval/runtime-identity.js";

const base = realpathSync(mkdtempSync(join(tmpdir(), "agboss-runtime-identity-")));
let seq = 0;
const folder = (...parts: string[]): string => {
  const dir = join(base, `t${String(seq++)}`, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

describe("the lockfiles", () => {
  it.each(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"])(
    "%s is one, and its digest is its text's",
    (name) => {
      const root = folder();
      writeFileSync(join(root, name), "one\r\ntwo\n");

      expect(runtimeIdentityOf(root).lockfileDigest).toBe(sha("one\ntwo\n"));
    },
  );

  it("are not any other file, nor a folder of the name", () => {
    const root = folder();
    writeFileSync(join(root, "package-lock.json.bak"), "x");
    writeFileSync(join(root, "lock"), "x");

    expect(runtimeIdentityOf(root)).not.toHaveProperty("lockfileDigest");
  });

  it("are every one of the folder and every one above it up to the repository's top, named by where they are from the project", () => {
    const top = folder();
    mkdirSync(join(top, ".git"));
    const mid = join(top, "apps");
    const root = join(mid, "desk");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "package-lock.json"), "own");
    writeFileSync(join(root, "yarn.lock"), "own-yarn");
    writeFileSync(join(mid, "pnpm-lock.yaml"), "mid");
    writeFileSync(join(top, "package-lock.json"), "top");
    const paths = [
      join(root, "package-lock.json"),
      join(root, "yarn.lock"),
      join(mid, "pnpm-lock.yaml"),
      join(top, "package-lock.json"),
    ];
    const text = new Map(
      paths.map((path, at) => [path, ["own", "own-yarn", "mid", "top"][at] ?? ""]),
    );
    const lines = paths.map((path) => `${relative(root, path)}\n${sha(text.get(path) ?? "")}`);

    expect(runtimeIdentityOf(root).lockfileDigest).toBe(sha(lines.join("\n")));
  });

  it("stop at the folder that has a .git, a folder or a file, and read nothing above it", () => {
    const outer = folder();
    writeFileSync(join(outer, "package-lock.json"), "above");
    const repo = join(outer, "repo");
    mkdirSync(join(repo, "app"), { recursive: true });
    writeFileSync(join(repo, ".git"), "gitdir: elsewhere");
    writeFileSync(join(repo, "app", "package-lock.json"), "own");

    expect(runtimeIdentityOf(join(repo, "app")).lockfileDigest).toBe(sha("own"));

    const withDir = join(outer, "repo2");
    mkdirSync(join(withDir, ".git"), { recursive: true });
    writeFileSync(join(withDir, "yarn.lock"), "top");
    expect(runtimeIdentityOf(withDir).lockfileDigest).toBe(sha("top"));
  });

  it("make a project's own and a copy of an old one differ from either alone: a copy hides nothing", () => {
    const top = folder();
    mkdirSync(join(top, ".git"));
    const root = join(top, "app");
    mkdirSync(root);
    writeFileSync(join(top, "package-lock.json"), "real");
    writeFileSync(join(root, "package-lock.json"), "copy");

    const both = runtimeIdentityOf(root).lockfileDigest;

    expect(both).not.toBe(sha("real"));
    expect(both).not.toBe(sha("copy"));
    expect(runtimeIdentityOf(top).lockfileDigest).toBe(sha("real"));
  });
});
