/**
 * #1467, #1466: where the base branch's project is, read from git alone: the head's own files and arguments are never
 * the place to look for the base's application or its trust files.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  baseNearestRootOf,
  baseProjectOf,
  baseTreeHasTrustFiles,
  baseTrustRootsOf,
  fromTop,
} from "../../src/cli/base-project.js";
import { plainDir, repoOf } from "./gate-pr-repo.js";

const named = (application: unknown): string => JSON.stringify({ agboss: { application } });

describe("the trust roots of the base tree", () => {
  it("are the folders holding a registry or a ledger, each once, from the top, outside node_modules", () => {
    const top = repoOf({
      "signers.jsonl": "{}",
      "eval/approvals.jsonl": "{}",
      "app/signers.jsonl": "{}",
      "app/eval/approvals.jsonl": "{}",
      "other/eval/approvals.jsonl": "{}",
      "node_modules/pkg/signers.jsonl": "{}",
      "a/node_modules/b/eval/approvals.jsonl": "{}",
      "notsigners.jsonl": "{}",
      "app/xsigners.jsonl": "{}",
      "app/xeval/approvals.jsonl": "{}",
      "app/signers.jsonl.bak": "{}",
      "docs/eval/approvals.jsonl.md": "{}",
    });

    expect([...baseTrustRootsOf(top, "HEAD")].sort()).toEqual(["", "app", "other"]);
    expect(baseTrustRootsOf(top, "HEAD")).toHaveLength(3);
    expect(baseTreeHasTrustFiles(top, "HEAD")).toBe(true);
  });

  it("are none in a tree without them, at a ref that is not there and outside a repository", () => {
    const top = repoOf({ "README.md": "x", "node_modules/p/signers.jsonl": "{}" });
    const outside = plainDir();

    expect(baseTrustRootsOf(top, "HEAD")).toEqual([]);
    expect(baseTreeHasTrustFiles(top, "HEAD")).toBe(false);
    expect(baseTrustRootsOf(top, "no-such-ref")).toEqual([]);
    expect(baseTrustRootsOf(outside, "HEAD")).toEqual([]);
    expect(baseTreeHasTrustFiles(outside, "HEAD")).toBe(false);
  });

  it("see the base tree, not the working tree", () => {
    const top = repoOf({ "README.md": "x" });
    writeFileSync(join(top, "signers.jsonl"), "{}");

    expect(baseTrustRootsOf(top, "HEAD")).toEqual([]);
  });
});

describe("the project of the base branch", () => {
  it("is the application its nearest package.json names, and the folder of the nearest package.json above the application", () => {
    const top = repoOf({
      "package.json": named("src/app.ts"),
      "src/app.ts": "",
    });

    expect(baseProjectOf(top, "HEAD")).toEqual({ application: "src/app.ts", root: "" });
  });

  it("is found from a folder below the top: the nearest package.json that names an application wins, the root is the one above the application", () => {
    const top = repoOf({
      "package.json": named("root-app.ts"),
      "packages/a/package.json": named("src/app.ts"),
      "packages/a/src/app.ts": "",
      "packages/a/src/deep/x.ts": "",
      "packages/b/package.json": JSON.stringify({ name: "b" }),
    });

    expect(baseProjectOf(join(top, "packages/a/src/deep"), "HEAD")).toEqual({
      application: "packages/a/src/app.ts",
      root: "packages/a",
    });
    // a package.json that names none is passed over: the one above it is the base's
    expect(baseProjectOf(join(top, "packages/b"), "HEAD")).toEqual({
      application: "root-app.ts",
      root: "",
    });
  });

  it("takes the nearest package.json above the application as its root, not the one that names it", () => {
    const top = repoOf({
      "package.json": named("packages/a/src/app.ts"),
      "packages/a/package.json": JSON.stringify({ name: "a" }),
      "packages/a/src/app.ts": "",
    });

    expect(baseProjectOf(top, "HEAD")).toEqual({
      application: "packages/a/src/app.ts",
      root: "packages/a",
    });
  });

  it("falls back to the working directory as the root when no package.json is above the application", () => {
    const top = repoOf({
      "packages/a/package.json": named("../b/app.ts"),
      "packages/b/app.ts": "",
    });

    expect(baseProjectOf(join(top, "packages/a"), "HEAD")).toEqual({
      application: "packages/b/app.ts",
      root: "packages/a",
    });
  });

  it("is none when the base names no application: no key, an empty name, a name that is no text, a file that is no JSON", () => {
    for (const text of [
      JSON.stringify({ name: "x" }),
      named(""),
      named(7),
      named(null),
      JSON.stringify({ agboss: null }),
      "{ not json",
    ]) {
      const top = repoOf({ "package.json": text });

      expect(baseProjectOf(top, "HEAD")).toBeUndefined();
    }
  });

  it("is none at a ref that is not there and outside a repository", () => {
    const top = repoOf({ "package.json": named("app.ts") });
    const outside = plainDir();

    expect(baseProjectOf(top, "no-such-ref")).toBeUndefined();
    expect(baseProjectOf(outside, "HEAD")).toBeUndefined();
  });

  it("is the base's: a package.json that only the working tree holds is not read", () => {
    const top = repoOf({ "README.md": "x" });
    writeFileSync(join(top, "package.json"), named("app.ts"));

    expect(baseProjectOf(top, "HEAD")).toBeUndefined();
  });
});

describe("a folder whose name holds a backslash", () => {
  it("is a folder of that name, not two: its package.json is found, and the root is named as the folder is", () => {
    const top = repoOf({
      "package.json": "{}",
      "we\\ird/package.json": named("src/app.ts"),
      "we\\ird/src/app.ts": "",
      "we\\ird/signers.jsonl": "{}",
    });

    expect(baseProjectOf(join(top, "we\\ird"), "HEAD")).toEqual({
      application: "we\\ird/src/app.ts",
      root: "we\\ird",
    });
    expect(baseNearestRootOf(join(top, "we\\ird", "src"), "HEAD")).toBe("we\\ird");
    expect(baseTrustRootsOf(top, "HEAD")).toEqual(["we\\ird"]);
  });
});

describe("the base's nearest project root", () => {
  it("is the folder of the nearest package.json at the ref, from the top, empty for the top", () => {
    const top = repoOf({
      "package.json": "{}",
      "packages/a/package.json": "{}",
      "packages/a/src/x.ts": "",
      "docs/y.md": "",
    });

    expect(baseNearestRootOf(join(top, "packages/a/src"), "HEAD")).toBe("packages/a");
    expect(baseNearestRootOf(join(top, "packages/a"), "HEAD")).toBe("packages/a");
    expect(baseNearestRootOf(join(top, "docs"), "HEAD")).toBe("");
    expect(baseNearestRootOf(top, "HEAD")).toBe("");
  });

  it("is empty when no package.json is at the ref, and outside a repository", () => {
    const top = repoOf({ "sub/x.ts": "" });
    const outside = plainDir();
    writeFileSync(join(top, "package.json"), "{}");

    expect(baseNearestRootOf(join(top, "sub"), "HEAD")).toBe("");
    expect(baseNearestRootOf(outside, "HEAD")).toBe("");
  });
});

describe("a path from the top of the repository", () => {
  it("is relative to the top, with the links of the path resolved", () => {
    const top = repoOf({ "a/b.txt": "" });

    expect(fromTop(top, join(top, "a/b.txt"))).toBe("a/b.txt");
    expect(fromTop(join(top, "a"), join(top, "a"))).toBe("a");
    expect(fromTop(top, top)).toBe("");
  });

  it("is relative to the working directory outside a repository", () => {
    const outside = plainDir();
    mkdirSync(join(outside, "x"));

    expect(fromTop(outside, join(outside, "x"))).toBe("x");
  });
});
