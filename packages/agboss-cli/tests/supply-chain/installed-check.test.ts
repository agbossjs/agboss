/**
 * #1485 — where the installed copy is looked for: the way Node looks, from the application's folder up to the
 * lockfile's; and the package managers' own records of the install.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installedProblems, searchedFolders } from "../../src/supply-chain/installed-check.js";
import type { ProvenanceEntry } from "../../src/supply-chain/verify-package.js";
import { installRecorded, recorded } from "./recorded.js";

const core = recorded.packages["@agboss/core"];
if (core === undefined) throw new Error("no recording");

const entry = (over: Partial<ProvenanceEntry> = {}): ProvenanceEntry => ({
  version: "0.1.1",
  integrity: core.integrity,
  developmentOnly: false,
  status: "verified",
  repository: "r",
  workflow: "w",
  commitHash: "c",
  transparencyLogEntry: "1",
  verifiedAt: "t",
  ...over,
});
const verified = (over: Partial<ProvenanceEntry> = {}) => new Map([["@agboss/core", entry(over)]]);
const folder = (): string => mkdtempSync(join(tmpdir(), "agboss-inst-"));

describe("the folders searched", () => {
  it("from the application's folder up to the lockfile's, nearest first", () => {
    expect(searchedFolders("/r/apps/desk", "/r")).toEqual(["/r/apps/desk", "/r/apps", "/r"]);
    expect(searchedFolders("/r", "/r")).toEqual(["/r"]);
  });

  it("the lockfile's folder alone where the application is not inside it", () => {
    expect(searchedFolders("/elsewhere/app", "/r")).toEqual(["/r"]);
    expect(searchedFolders("/r-other", "/r")).toEqual(["/r"]);
  });
});

describe("the copy the application resolves", () => {
  it("the nearest one decides: a clean copy at the lockfile's folder does not cover a planted one nearer the application", () => {
    const root = folder();
    installRecorded(root, "@agboss/core");
    const app = join(root, "apps", "desk");
    mkdirSync(app, { recursive: true });
    installRecorded(app, "@agboss/core", { version: "6.6.6" });
    expect(
      installedProblems(app, join(root, "package-lock.json"), verified())[0]?.message,
    ).toContain("6.6.6 is what is installed");
    expect(installedProblems(root, join(root, "package-lock.json"), verified())).toEqual([]);
  });

  it("a copy found nearer, clean, passes; one hoisted to the lockfile's folder passes from the application", () => {
    const root = folder();
    installRecorded(root, "@agboss/core");
    const app = join(root, "apps", "desk");
    mkdirSync(app, { recursive: true });
    expect(installedProblems(app, join(root, "package-lock.json"), verified())).toEqual([]);
  });
});

describe("the other package managers' records", () => {
  it("pnpm: the virtual store's lockfile pins the bytes, under either key form", () => {
    for (const key of ["@agboss/core@0.1.1", "/@agboss/core@0.1.1"]) {
      const root = folder();
      installRecorded(root, "@agboss/core", { record: false });
      mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
      const write = (integrity: string): void => {
        writeFileSync(
          join(root, "node_modules", ".pnpm", "lock.yaml"),
          `packages:\n  '${key}':\n    resolution: {integrity: ${integrity}}\n`,
        );
      };
      write(core.integrity);
      expect(installedProblems(root, join(root, "pnpm-lock.yaml"), verified())).toEqual([]);
      write(recorded.packages["@agboss/cli"]?.integrity ?? "");
      expect(
        installedProblems(root, join(root, "pnpm-lock.yaml"), verified())[0]?.message,
      ).toContain("pins other bytes");
    }
  });

  it("pnpm: no record, or a record that cannot be read, is no pass", () => {
    const root = folder();
    installRecorded(root, "@agboss/core", { record: false });
    expect(installedProblems(root, join(root, "pnpm-lock.yaml"), verified())[0]?.message).toContain(
      "keeps no record",
    );
    mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), "a: [1");
    expect(installedProblems(root, join(root, "pnpm-lock.yaml"), verified())[0]?.message).toContain(
      "keeps no record",
    );
    writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), "packages: 1\n");
    expect(installedProblems(root, join(root, "pnpm-lock.yaml"), verified())[0]?.message).toContain(
      "keeps no record",
    );
  });

  it("Yarn Classic keeps no sha512: the version is what is checked", () => {
    const root = folder();
    installRecorded(root, "@agboss/core", { record: false });
    expect(installedProblems(root, join(root, "yarn.lock"), verified())).toEqual([]);
    installRecorded(root, "@agboss/core", { record: false, version: "0.1.0" });
    expect(installedProblems(root, join(root, "yarn.lock"), verified())[0]?.message).toContain(
      "0.1.0 is what is installed",
    );
  });

  it("npm-shrinkwrap.json is npm's", () => {
    const root = folder();
    installRecorded(root, "@agboss/core");
    expect(installedProblems(root, join(root, "npm-shrinkwrap.json"), verified())).toEqual([]);
  });
});
