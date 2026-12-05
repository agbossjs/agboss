/**
 * #1485 — the installed tree at its edges: a record of the package manager that is missing, of another shape, or
 * pins no text; a copy found nearer or further; a folder whose name only begins with two dots. What the install
 * cannot show is no pass.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  installedProblems,
  installedVersionOf,
  searchedFolders,
} from "../../src/supply-chain/installed-check.js";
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
const folder = (): string => mkdtempSync(join(tmpdir(), "agboss-inst-edge-"));
const write = (dir: string, name: string, body: unknown): void => {
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(
    join(dir, "node_modules", name),
    typeof body === "string" ? body : JSON.stringify(body),
  );
};
const messageOf = (root: string, lock: string): string | undefined =>
  installedProblems(root, join(root, lock), verified())[0]?.message;
const NO_RECORD =
  "the install keeps no record of the bytes it installed, or it is a link, not a registry copy";

describe("the folders searched, at their edges", () => {
  it("a folder whose name begins with two dots is inside the lockfile's", () => {
    expect(searchedFolders("/r/..cache", "/r")).toEqual(["/r/..cache", "/r"]);
    expect(searchedFolders("/r/..", "/r")).toEqual(["/r"]);
    expect(searchedFolders("/r/../x", "/r")).toEqual(["/r"]);
  });
});

describe("the version the application resolves", () => {
  const install = (dir: string, version: unknown): void => {
    mkdirSync(join(dir, "node_modules", "@agboss", "core"), { recursive: true });
    writeFileSync(
      join(dir, "node_modules", "@agboss", "core", "package.json"),
      typeof version === "string" && /^[{[]/u.test(version) ? version : JSON.stringify({ version }),
    );
  };

  it("is looked for up the tree: a folder without the package leaves the search to the next", () => {
    const root = folder();
    const app = join(root, "apps", "desk");
    mkdirSync(app, { recursive: true });
    install(root, "0.1.1");
    expect(installedVersionOf(app, join(root, "package-lock.json"), "@agboss/core")).toBe("0.1.1");
    expect(installedVersionOf(app, join(root, "package-lock.json"), "@agboss/cli")).toBeUndefined();
  });

  it("the nearest copy decides, even one that states no version", () => {
    const root = folder();
    const app = join(root, "apps", "desk");
    mkdirSync(app, { recursive: true });
    install(root, "0.1.1");
    install(app, 5);
    expect(
      installedVersionOf(app, join(root, "package-lock.json"), "@agboss/core"),
    ).toBeUndefined();
    install(app, "{ not json");
    expect(
      installedVersionOf(app, join(root, "package-lock.json"), "@agboss/core"),
    ).toBeUndefined();
    install(app, "[1]");
    expect(
      installedVersionOf(app, join(root, "package-lock.json"), "@agboss/core"),
    ).toBeUndefined();
    install(app, "0.2.0");
    expect(installedVersionOf(app, join(root, "package-lock.json"), "@agboss/core")).toBe("0.2.0");
  });
});

describe("npm's record of the install", () => {
  it("a record that has no entry for the package, an entry of no integrity or one that is no text keeps none", () => {
    for (const record of [
      { packages: {} },
      { packages: { "node_modules/@agboss/core": {} } },
      { packages: { "node_modules/@agboss/core": { integrity: 5 } } },
      { packages: { "node_modules/@agboss/core": "x" } },
      { packages: { "node_modules/@agboss/core": null } },
      { packages: [] },
      { packages: "x" },
      {},
      [],
      "null",
      "{ not json",
    ]) {
      const root = folder();
      installRecorded(root, "@agboss/core", { record: false });
      write(root, ".package-lock.json", record);
      expect(messageOf(root, "package-lock.json")).toContain(NO_RECORD);
    }
  });

  it("no record file at all keeps none", () => {
    const root = folder();
    installRecorded(root, "@agboss/core", { record: false });
    expect(messageOf(root, "package-lock.json")).toContain(NO_RECORD);
  });
});

describe("pnpm's record of the install", () => {
  const pnpm = (yaml: string): string | undefined => {
    const root = folder();
    installRecorded(root, "@agboss/core", { record: false });
    mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), yaml);
    return messageOf(root, "pnpm-lock.yaml");
  };

  it("a file that is empty or null, has no packages, or has an entry of another shape keeps none", () => {
    for (const yaml of [
      "",
      "null\n",
      "packages:\n",
      "packages: {}\n",
      "lockfileVersion: 9\n",
      "packages:\n  '@agboss/core@0.1.1': null\n",
      "packages:\n  '@agboss/core@0.1.1': {}\n",
      "packages:\n  '@agboss/core@0.1.1':\n    resolution: 5\n",
      "packages:\n  '@agboss/core@0.1.1':\n    resolution: {}\n",
      "packages:\n  '@agboss/core@0.1.1':\n    resolution: {integrity: 5}\n",
    ])
      expect(pnpm(yaml)).toContain(NO_RECORD);
  });

  it("the entry of the installed version, under either key form, is the record", () => {
    expect(
      pnpm(`packages:\n  '@agboss/core@0.1.1':\n    resolution: {integrity: ${core.integrity}}\n`),
    ).toBeUndefined();
    expect(
      pnpm(`packages:\n  '/@agboss/core@0.1.1':\n    resolution: {integrity: ${core.integrity}}\n`),
    ).toBeUndefined();
    expect(
      pnpm(`packages:\n  '@agboss/core@0.1.0':\n    resolution: {integrity: ${core.integrity}}\n`),
    ).toContain(NO_RECORD);
  });
});

describe("the words of a mismatch", () => {
  it("name the package and its verified version, and the reason", () => {
    const root = folder();
    installRecorded(root, "@agboss/core", {
      integrity: recorded.packages["@agboss/cli"]?.integrity ?? "",
    });
    expect(installedProblems(root, join(root, "package-lock.json"), verified())).toEqual([
      {
        code: "supply-chain.provenance-mismatch",
        message:
          "@agboss/core@0.1.1: the install pins other bytes than the lockfile and the attestation",
      },
    ]);
    const bare = folder();
    expect(installedProblems(bare, join(bare, "package-lock.json"), verified())).toEqual([
      {
        code: "supply-chain.provenance-mismatch",
        message: "@agboss/core@0.1.1: it is not installed where the application resolves it",
      },
    ]);
    expect(
      installedProblems(bare, join(bare, "package-lock.json"), verified({ developmentOnly: true })),
    ).toEqual([]);
    expect(
      installedProblems(bare, join(bare, "package-lock.json"), verified({ status: "overridden" })),
    ).toEqual([]);
  });

  it("a package.json that cannot be read is told so", () => {
    const root = folder();
    mkdirSync(join(root, "node_modules", "@agboss", "core"), { recursive: true });
    writeFileSync(join(root, "node_modules", "@agboss", "core", "package.json"), "{ no");
    expect(messageOf(root, "package-lock.json")).toBe(
      "@agboss/core@0.1.1: its installed package.json cannot be read",
    );
  });
});
