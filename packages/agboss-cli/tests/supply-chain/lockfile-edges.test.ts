/**
 * #1485 — the edges of what the lockfile readers decide: which text is a record, which specifier is a path, what
 * a lockfile entry is made of when it is malformed, and what each format says of an alias, a link and a local
 * copy. Each case is one decision of the stage's input: a package taken for another kind, or read at all when
 * it should not be, is a compromised package that passes (or an honest one refused).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  declaredDependenciesOf,
  nearestLockfile,
  readLockfile,
} from "../../src/supply-chain/lockfile.js";
import {
  isLocalSpecifier,
  isRecord,
  isScopeAlias,
  npmAliasTarget,
  sha512IntegrityOf,
  type LockedPackage,
} from "../../src/supply-chain/lockfile-types.js";
import { npmLockPackages } from "../../src/supply-chain/npm-lock.js";
import { pnpmLockPackages } from "../../src/supply-chain/pnpm-lock.js";
import { isBerryLock, yarnLockPackages } from "../../src/supply-chain/yarn-lock.js";

const SHA = `sha512-${"A".repeat(86)}==`;
const REGISTRY = "https://registry.npmjs.org/@agboss/core/-/core-0.1.1.tgz";

const registryCopy = (name: string, over: Partial<LockedPackage> = {}): LockedPackage => ({
  name,
  version: "0.1.1",
  integrity: SHA,
  source: "registry",
  developmentOnly: false,
  ...over,
});
const placeholder = (name: string, source: "local" | "alias"): LockedPackage => ({
  name,
  version: "",
  integrity: undefined,
  source,
  developmentOnly: false,
});

function project(files: Record<string, string | object>, parent?: string): string {
  const dir = mkdtempSync(join(parent ?? tmpdir(), "agboss-edge-"));
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
}

describe("the small decisions of the lockfile types", () => {
  it.each([
    [{}, true],
    [{ a: 1 }, true],
    [[], false],
    [[1], false],
    [null, false],
    [undefined, false],
    ["text", false],
    [5, false],
    [true, false],
  ])("isRecord(%j) is %s", (value, expected) => {
    expect(isRecord(value)).toBe(expected);
  });

  it.each([
    ["@agboss/core", "evil", true],
    ["evil", "@agboss/core", true],
    ["@agboss/core", "@agboss/other", true],
    ["@agboss/core", "@agboss/core", false],
    ["left-pad", "right-pad", false],
    ["left-pad", "left-pad", false],
    ["x@agboss/", "y", false],
    ["y", "x@agboss/", false],
  ])("a package at %s that is %s is an alias: %s", (path, real, expected) => {
    expect(isScopeAlias(path, real)).toBe(expected);
  });

  it.each([
    ["npm:@agboss/core@^0.1.0", "@agboss/core"],
    ["npm:@agboss/core", "@agboss/core"],
    ["npm:left-pad@1", "left-pad"],
    ["npm:left-pad", "left-pad"],
    ["^0.1.0", undefined],
    ["0.1.0", undefined],
    ["file:../x", undefined],
    ["xnpm:left-pad", undefined],
  ])("the package %s names is %s", (specifier, target) => {
    expect(npmAliasTarget(specifier)).toBe(target);
  });

  it("an integrity is a sha512 of 64 bytes in base64 and nothing else", () => {
    expect(sha512IntegrityOf(SHA)).toBe(SHA);
    expect(sha512IntegrityOf(`sha512-${"+/aZ09".repeat(14)}${"A".repeat(2)}==`)).toBeDefined();
    for (const value of [
      undefined,
      5,
      {},
      "",
      `sha256-${"A".repeat(86)}==`,
      `x${SHA}`,
      `${SHA}x`,
      `sha512-${"A".repeat(85)}==`,
      `sha512-${"A".repeat(87)}==`,
      `sha512-${"A".repeat(86)}=`,
      `sha512-${"A".repeat(85)}-=`,
      [SHA],
    ])
      expect(sha512IntegrityOf(value)).toBeUndefined();
  });

  it.each([
    "file:../core",
    "link:../core",
    "workspace:*",
    "portal:../core",
    "git+ssh://git@github.com/x/y.git",
    "github:agbossjs/agboss",
    "https://example.com/core.tgz",
    "http://example.com/core.tgz",
    "./core",
    "../core",
    "/abs/core",
    "agbossjs/agboss",
    "agboss_js.x-y/agboss_core.z-w",
  ])("%s is a path, a workspace or a URL", (specifier) => {
    expect(isLocalSpecifier(specifier)).toBe(true);
  });

  it.each([
    "^0.1.0",
    "0.1.1",
    "latest",
    "npm:@agboss/core@0.1.1",
    ">=0.1.0 <0.2.0",
    "agbossjs/agboss/extra",
    "x-file:y",
    "x-link:y",
    "x-workspace:*",
    "x@https:",
  ])("%s names a registry version", (specifier) => {
    expect(isLocalSpecifier(specifier)).toBe(false);
  });
});

describe("package.json beside the lockfile", () => {
  it("keeps a specifier only where it is a text; a table of another shape is no table", () => {
    const dir = project({
      "package.json": {
        dependencies: { "@agboss/core": "^0.1.0", broken: 5, nothing: null },
        devDependencies: ["@agboss/cli"],
        optionalDependencies: "x",
      },
    });
    const declared = declaredDependenciesOf(dir);
    expect(declared.specifiers).toEqual({ "@agboss/core": "^0.1.0" });
    expect([...declared.runtime].sort()).toEqual(["@agboss/core", "broken", "nothing"]);
    expect([...declared.development]).toEqual([]);
  });

  it("each table gives its names to its role; a name in two tables is declared once", () => {
    const dir = project({
      "package.json": {
        dependencies: { a: "1" },
        optionalDependencies: { b: "2" },
        devDependencies: { c: "3", a: "4" },
      },
    });
    const declared = declaredDependenciesOf(dir);
    expect([...declared.runtime].sort()).toEqual(["a", "b"]);
    expect([...declared.development].sort()).toEqual(["a", "c"]);
    // the production table is written last: it decides what a name is installed as
    expect(declared.specifiers).toEqual({ a: "1", b: "2", c: "3" });
  });

  it("a package.json that is not an object, or is missing, declares nothing", () => {
    for (const text of ["[1]", "5", "null", "{ not json"]) {
      const declared = declaredDependenciesOf(project({ "package.json": text }));
      expect(declared.specifiers).toEqual({});
      expect(declared.runtime.size + declared.development.size).toBe(0);
    }
    expect(declaredDependenciesOf(project({})).specifiers).toEqual({});
  });
});

describe("which lockfile and where", () => {
  it("none from the folder up is none: nothing to read, no lockfile named", () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-nolock-"));
    expect(nearestLockfile(dir)).toBeUndefined();
    expect(readLockfile(dir)).toEqual({ kind: "none" });
  });

  it("a folder whose path names bun.lock is no Bun lockfile", () => {
    const outer = mkdtempSync(join(tmpdir(), "agboss-bun-"));
    const inner = join(outer, "bun.lock.d");
    mkdirSync(inner);
    const dir = project({ "package.json": {}, "package-lock.json": { lockfileVersion: 3 } }, inner);
    expect(readLockfile(dir)).toMatchObject({ kind: "read", packages: [] });
  });

  it("a package.json names a path or a workspace as a local package, never one that is not in the scope", () => {
    const dir = project({
      "package.json": {
        dependencies: {
          "@agboss/core": "workspace:*",
          "@agboss/cli": "^0.1.1",
          "left-pad": "file:../left-pad",
          other: "workspace:*",
        },
      },
      "package-lock.json": { lockfileVersion: 3, packages: {} },
    });
    expect(readLockfile(dir)).toEqual({
      kind: "read",
      file: join(dir, "package-lock.json"),
      packages: [placeholder("@agboss/core", "local")],
    });
  });

  it("a local copy the lockfile already holds covers the declaration; a registry copy does not", () => {
    const dir = project({
      "package.json": {
        dependencies: { "@agboss/core": "file:../core", "@agboss/cli": "file:../cli" },
      },
      "package-lock.json": {
        lockfileVersion: 3,
        packages: {
          "node_modules/@agboss/core": { resolved: "../core", link: true },
          "node_modules/@agboss/cli": { version: "0.1.1", resolved: REGISTRY, integrity: SHA },
        },
      },
    });
    const read = readLockfile(dir);
    if (read.kind !== "read") throw new Error("expected a lockfile");
    expect(read.packages.map((one) => [one.name, one.source])).toEqual([
      ["@agboss/core", "local"],
      ["@agboss/cli", "registry"],
      ["@agboss/cli", "local"],
    ]);
    expect(read.packages[2]).toEqual(placeholder("@agboss/cli", "local"));
  });

  it("a local copy of another name does not cover the declaration", () => {
    const dir = project({
      "package.json": { dependencies: { "@agboss/core": "file:../core" } },
      "package-lock.json": {
        lockfileVersion: 3,
        packages: { "node_modules/@agboss/cli": { resolved: "../cli", link: true } },
      },
    });
    const read = readLockfile(dir);
    if (read.kind !== "read") throw new Error("expected a lockfile");
    expect(read.packages.map((one) => one.name)).toEqual(["@agboss/cli", "@agboss/core"]);
  });

  it("an npm: alias of package.json is a placeholder named for the package of the scope", () => {
    const dir = project({
      "package.json": {
        dependencies: {
          harmless: "npm:@agboss/core@^0.1.0",
          "@agboss/cli": "npm:evil@^1",
          fine: "npm:left-pad@^1",
        },
      },
      "package-lock.json": { lockfileVersion: 3, packages: {} },
    });
    const read = readLockfile(dir);
    if (read.kind !== "read") throw new Error("expected a lockfile");
    expect(read.packages).toEqual([
      placeholder("@agboss/core", "alias"),
      placeholder("@agboss/cli", "alias"),
    ]);
  });

  it("a text a format cannot read is named by the format: Bun, a lockfile that is no JSON", () => {
    const bun = project({ "bun.lock": "{}", "package.json": {} });
    expect(readLockfile(bun)).toEqual({
      kind: "unsupported",
      file: join(bun, "bun.lock"),
      reason: "Bun's lockfile format is not supported",
    });
    const broken = project({ "package-lock.json": "{ no", "package.json": {} });
    expect(readLockfile(broken)).toEqual({
      kind: "unsupported",
      file: join(broken, "package-lock.json"),
      reason: "the lockfile is not readable",
    });
    const version = project({ "package-lock.json": { lockfileVersion: 1 }, "package.json": {} });
    expect(readLockfile(version)).toMatchObject({
      reason: "the lockfile's version is not supported",
    });
  });
});

describe("package-lock.json: what an entry is", () => {
  const lock = (packages: object, version: unknown = 3): unknown => ({
    lockfileVersion: version,
    packages,
  });
  const read = (packages: object): readonly LockedPackage[] | undefined =>
    npmLockPackages(lock(packages));

  it("an entry is a registry package when its tarball is an http(s) URL, and nothing else is", () => {
    const entry = (resolved: unknown, more: object = {}): object => ({
      version: "0.1.1",
      resolved,
      integrity: SHA,
      ...more,
    });
    const sources = (packages: Record<string, object>): (string | undefined)[] =>
      (read(packages) ?? []).map((one) => one.source);
    expect(
      sources({
        "node_modules/@agboss/a": entry("https://registry.npmjs.org/a.tgz"),
        "node_modules/@agboss/b": entry("http://registry.example/b.tgz"),
        "node_modules/@agboss/c": entry("git+https://github.com/x/y.git#abc"),
        "node_modules/@agboss/d": entry("file:../d"),
        "node_modules/@agboss/e": entry(5),
        "node_modules/@agboss/f": entry(undefined),
        "node_modules/@agboss/g": entry(REGISTRY, { link: true }),
        "node_modules/@agboss/h": entry(REGISTRY, { link: "true" }),
        "node_modules/@agboss/i": entry([REGISTRY]),
      }),
    ).toEqual([
      "registry",
      "registry",
      "local",
      "local",
      "local",
      "local",
      "local",
      "registry",
      "local",
    ]);
  });

  it("a name that sits at the path of the scope is the path's, whatever the entry says of itself", () => {
    expect(
      read({
        "node_modules/@agboss/core": {
          name: "evil",
          version: "0.1.1",
          resolved: REGISTRY,
          integrity: SHA,
        },
      }),
    ).toEqual([registryCopy("@agboss/core", { source: "alias" })]);
  });

  it("a name the entry gives under another path is the entry's, as an alias", () => {
    expect(
      read({
        "node_modules/harmless": {
          name: "@agboss/core",
          version: "0.1.1",
          resolved: REGISTRY,
          integrity: SHA,
        },
        "node_modules/also": { name: 5, version: "0.1.1", resolved: REGISTRY, integrity: SHA },
      }),
    ).toEqual([registryCopy("@agboss/core", { source: "alias" })]);
  });

  it("a version that is no text is none; so is a missing one", () => {
    expect(
      read({
        "node_modules/@agboss/a": { version: 5, resolved: REGISTRY },
        "node_modules/@agboss/b": { resolved: REGISTRY },
      })?.map((one) => one.version),
    ).toEqual(["", ""]);
  });

  it("only an object under a path with node_modules is a copy", () => {
    expect(
      read({
        "packages/agboss": { name: "@agboss/core", version: "0.1.1", resolved: REGISTRY },
        "node_modules/@agboss/null": null,
        "node_modules/@agboss/text": "x",
        "node_modules/@agboss/list": [1],
        "node_modules/@agboss/ok": { version: "0.1.1", resolved: REGISTRY, integrity: SHA },
        "node_modules/left-pad": { version: "1.0.0", resolved: REGISTRY },
        "node_modules/a/node_modules/@agboss/nested": { version: "0.1.1", resolved: REGISTRY },
      })?.map((one) => one.name),
    ).toEqual(["@agboss/ok", "@agboss/nested"]);
  });

  it("a lockfile of another shape holds nothing: not an object, no table", () => {
    expect(npmLockPackages(null)).toBeUndefined();
    expect(npmLockPackages("x")).toBeUndefined();
    expect(npmLockPackages([{ lockfileVersion: 3 }])).toBeUndefined();
    expect(npmLockPackages({ lockfileVersion: "3" })).toBeUndefined();
    expect(npmLockPackages({ lockfileVersion: 3 })).toEqual([]);
    expect(npmLockPackages({ lockfileVersion: 3, packages: [1] })).toEqual([]);
    expect(npmLockPackages({ lockfileVersion: 3, packages: "x" })).toEqual([]);
  });
});

describe("pnpm-lock.yaml: what an entry is", () => {
  const importer = (body: string): string => `importers:\n  .:\n${body}\n`;
  const v9 = (body: string, packages = ""): string =>
    `lockfileVersion: '9.0'\n${importer(body)}${packages === "" ? "" : `packages:\n${packages}`}`;
  const key = "'@agboss/core@0.1.1'";
  const registered = (extra = ""): string =>
    `  ${key}:\n    resolution: {integrity: ${SHA}}\n${extra}`;

  it("the lockfile's version is a text or a number, and its major is 6 or 9, whole", () => {
    const body = `packages:\n  '@agboss/core@0.1.1':\n    resolution: {integrity: ${SHA}}\n`;
    expect(pnpmLockPackages(`lockfileVersion: 9.0\n${body}`)).toHaveLength(1);
    expect(pnpmLockPackages(`lockfileVersion: 9\n${body}`)).toHaveLength(1);
    expect(pnpmLockPackages(`lockfileVersion: '9.0'\n${body}`)).toHaveLength(1);
    expect(pnpmLockPackages(`lockfileVersion: '6.0'\n${body}`)).toHaveLength(1);
    for (const version of ["'90.0'", "'69.0'", "'5.4'", "true", "[9]", "{9: 1}", "null", ""])
      expect(pnpmLockPackages(`lockfileVersion: ${version}\n${body}`)).toBeUndefined();
    expect(pnpmLockPackages(body)).toBeUndefined();
  });

  it("a text that is no mapping is no lockfile", () => {
    for (const text of ["", "null", "just text", "- a\n- b\n", "5"])
      expect(pnpmLockPackages(text)).toBeUndefined();
  });

  it("v9: an importer's three tables decide what a package is installed as", () => {
    const row = "      '@agboss/core':\n        specifier: ^0.1.1\n        version: 0.1.1\n";
    const developmentOnly = (tables: string): readonly boolean[] =>
      (pnpmLockPackages(v9(tables, registered())) ?? []).map((one) => one.developmentOnly);
    const devToo = `    devDependencies:\n${row}`;
    expect(developmentOnly(`    dependencies:\n${row}${devToo}`)).toEqual([false]);
    expect(developmentOnly(`    optionalDependencies:\n${row}${devToo}`)).toEqual([false]);
    expect(developmentOnly(devToo)).toEqual([true]);
  });

  it("v9: an importer entry of a name of the scope that is no mapping is refused as an alias; tables of another shape say nothing", () => {
    const text = `lockfileVersion: '9.0'\nimporters:\n  a: 5\n  b:\n    dependencies: 7\n    devDependencies:\n      '@agboss/core': null\n      '@agboss/cli': text\npackages:\n${registered()}`;
    expect(pnpmLockPackages(text)).toEqual([
      placeholder("@agboss/core", "alias"),
      placeholder("@agboss/cli", "alias"),
    ]);
    expect(
      pnpmLockPackages(`lockfileVersion: '9.0'\nimporters: 5\npackages:\n${registered()}`),
    ).toEqual([registryCopy("@agboss/core")]);
    expect(
      pnpmLockPackages(`lockfileVersion: '9.0'\nimporters: [1]\npackages:\n${registered()}`),
    ).toEqual([registryCopy("@agboss/core")]);
  });

  it("v9: a link names a local package of the scope; one that is not of the scope is not read", () => {
    const text = v9(
      "    dependencies:\n      '@agboss/core':\n        specifier: link:../core\n        version: link:../core\n      '@agboss/cli':\n        specifier: file:../cli\n        version: file:../cli\n      left-pad:\n        specifier: link:../lp\n        version: link:../lp\n      '@agboss/redis':\n        specifier: ^0.1.1\n        version: 0.1.1\n      '@agboss/mongodb':\n        specifier: ^0.1.1\n        version: x-link:y\n      '@agboss/postgres':\n        specifier: ^0.1.1\n        version: x-file:y\n      '@agboss/langfuse':\n        specifier: ^0.1.1\n        version: ['link:../lf']\n",
    );
    // a version that is neither a semver nor a path is no package of the scope at all: refused as an alias
    expect(pnpmLockPackages(text)).toEqual([
      placeholder("@agboss/mongodb", "alias"),
      placeholder("@agboss/postgres", "alias"),
      placeholder("@agboss/langfuse", "alias"),
      placeholder("@agboss/core", "local"),
      placeholder("@agboss/cli", "local"),
    ]);
  });

  it("v9: a link is reported once, with a local copy of the same name or when two importers link it", () => {
    const link =
      "      '@agboss/core':\n        specifier: link:../core\n        version: link:../core\n";
    const text = `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n${link}  apps/a:\n    dependencies:\n${link}`;
    expect(pnpmLockPackages(text)).toEqual([placeholder("@agboss/core", "local")]);
    const withCopy = `${text}packages:\n  '@agboss/core@file:../core':\n    resolution: {directory: ../core, type: directory}\n`;
    expect(pnpmLockPackages(withCopy)).toEqual([
      {
        name: "@agboss/core",
        version: "file:../core",
        integrity: undefined,
        source: "local",
        developmentOnly: false,
      },
    ]);
    const withRegistry = `${text}packages:\n${registered()}`;
    expect(pnpmLockPackages(withRegistry)).toEqual([
      registryCopy("@agboss/core"),
      placeholder("@agboss/core", "local"),
    ]);
  });

  it("v9: a name that is another's, or another's resolution, is an alias; a peer suffix is no name", () => {
    const entry = (name: string, specifier: string, version: string): string =>
      `      '${name}':\n        specifier: ${specifier}\n        version: ${JSON.stringify(version)}\n`;
    const aliases = (body: string, packages = ""): readonly LockedPackage[] =>
      (pnpmLockPackages(v9(`    dependencies:\n${body}`, packages)) ?? []).filter(
        (one) => one.source === "alias",
      );
    // by the specifier, written either way round
    expect(aliases(entry("harmless", "npm:@agboss/core@^0.1.0", "@agboss/core@0.1.1"))).toEqual([
      placeholder("@agboss/core", "alias"),
    ]);
    expect(aliases(entry("@agboss/core", "npm:evil@^1", "evil@1.0.0"))).toEqual([
      placeholder("@agboss/core", "alias"),
    ]);
    // by the resolution alone: a name, a scoped name, a name with a digit
    expect(aliases(entry("harmless", "^0.1.0", "@agboss/core@0.1.1"))).toEqual([
      placeholder("@agboss/core", "alias"),
    ]);
    expect(aliases(entry("@agboss/core", "^1.0.0", "evil@1.0.0"))).toEqual([
      placeholder("@agboss/core", "alias"),
    ]);
    expect(aliases(entry("@agboss/core", "^1.0.0", "3d-evil@1.0.0"))).toEqual([
      placeholder("@agboss/core", "alias"),
    ]);
    expect(aliases(entry("@agboss/core", "^1.0.0", "@evil/pkg@1.0.0(peer@1.0.0)"))).toEqual([
      placeholder("@agboss/core", "alias"),
    ]);
    // the specifier alone says it, whatever the resolution looks like
    expect(aliases(entry("harmless", "npm:@agboss/core@^0.1.0", "0.1.1"))).toEqual([
      placeholder("@agboss/core", "alias"),
    ]);
    expect(aliases(entry("harmless", "npm:@agboss/core", "link:../x"))).toEqual([
      placeholder("@agboss/core", "alias"),
    ]);
    // a resolution that is not a text is no semver: refused
    expect(
      aliases(
        "      '@agboss/core':\n        specifier: ^1.0.0\n        version: ['evil@1.0.0']\n",
      ),
    ).toEqual([placeholder("@agboss/core", "alias")]);
    // every part of a semver may be of any length
    expect(aliases(entry("@agboss/postgres", "^10.20.30", "10.20.30"))).toEqual([]);
    expect(aliases(entry("@agboss/postgres", "^10.20.30", "10.20.30-rc.10+b.20"))).toEqual([]);
    // a specifier that is no text is not read as one
    expect(
      aliases("      '@agboss/core':\n        specifier: ['npm:evil@1']\n        version: 0.1.1\n"),
    ).toEqual([]);
    expect(
      aliases(
        "      harmless:\n        specifier: ['npm:@agboss/core@1']\n        version: 0.1.1\n",
      ),
    ).toEqual([]);
    // a plain semver, with or without peers (that may nest, and name anything), is the package itself
    for (const version of [
      "0.1.1",
      "0.1.1-rc.1",
      "0.1.1+build.5",
      "0.1.1-rc.1+build.5",
      "0.1.1(@agboss/core@0.1.1)",
      "0.1.1(zod@3.0.0)",
      "0.1.1(zod@3.0.0)(react@18.0.0)",
      "0.1.1(a@1(b@2))",
      "link:../a@b",
      "file:../x",
    ])
      expect(aliases(entry("@agboss/postgres", "^0.1.1", version))).toEqual([]);
    // anything else under a name of the scope is not that package: refused as an alias, whatever it looks like
    for (const version of [
      "@agboss/core",
      "@agboss/core@0.1.1",
      "evil",
      "evil@1.0.0",
      "Foo@1.0.0",
      "a_b@1.0.0",
      "-x@1",
      "@/x@1",
      "@evil@1",
      "npm:@agboss/core@0.1.1",
      "npm:evil@1.0.0",
      " 0.1.1",
      "0.1.1 ",
      "0.1.1 evil@1.0.0",
      "0.1",
      "latest",
      "^0.1.1",
      "01.1.1x",
      "0.1.1(",
      "0.1.1)",
      "0.1.1(x)@evil@1.0.0",
      "0.1.1(x))@evil",
      "0.1.1\nevil@1",
      "0.1.\u0661",
      "lînk:../x",
      "Link:../x",
      "http://example.com/x.tgz",
      "git+ssh://git@github.com/x/y.git",
      "",
    ])
      expect(aliases(entry("@agboss/postgres", "^0.1.1", version))).toEqual([
        placeholder("@agboss/postgres", "alias"),
      ]);
    // a name outside the scope that puts a package of the scope in its place: reported under the scope's name, in any case or spacing
    for (const version of [
      "@agboss/core@0.1.1",
      "@Agboss/Core@0.1.1",
      "@AGBOSS/core@0.1.1",
      " @agboss/core@0.1.1",
      "@agboss/core@0.1.1 ",
      "@agboss/core",
    ])
      expect(aliases(entry("harmless", "^0.1.0", version))).toEqual([
        placeholder("@agboss/core", "alias"),
      ]);
    // a name outside the scope under any other version is no concern of the scope's
    for (const version of [
      "0.1.1",
      "Foo@1.0.0",
      "evil@1",
      "npm:evil@1",
      "",
      "@evil/pkg@1",
      "@agb\u043ess/core@1",
    ])
      expect(aliases(entry("harmless", "^0.1.0", version))).toEqual([]);
    // an entry with no version, or of another type, under a name of the scope
    expect(aliases(entry("@agboss/core", "5", "5"))).toEqual([
      placeholder("@agboss/core", "alias"),
    ]);
    const loose = "      '@agboss/core':\n        specifier: 5\n        version: 7\n";
    expect(aliases(loose)).toEqual([placeholder("@agboss/core", "alias")]);
    expect(aliases("      '@agboss/core': null\n")).toEqual([placeholder("@agboss/core", "alias")]);
    expect(aliases("      '@agboss/core': text\n")).toEqual([placeholder("@agboss/core", "alias")]);
    expect(aliases("      '@agboss/core':\n        specifier: ^1\n")).toEqual([
      placeholder("@agboss/core", "alias"),
    ]);
    // and under a name outside it, nothing
    expect(aliases("      harmless: null\n")).toEqual([]);
  });

  it("v9: an alias replaces the copy of its name in the packages and is one entry", () => {
    const text = `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@agboss/core':\n        specifier: npm:evil@^1\n        version: evil@1.0.0\n  apps/a:\n    dependencies:\n      '@agboss/core':\n        specifier: npm:evil@^1\n        version: evil@1.0.0\npackages:\n${registered()}  '@agboss/cli@0.1.1':\n    resolution: {integrity: ${SHA}}\n`;
    expect(pnpmLockPackages(text)).toEqual([
      registryCopy("@agboss/cli"),
      placeholder("@agboss/core", "alias"),
    ]);
  });

  it("a key of the packages: a slash, peers, a scope, a missing version; an entry that is no mapping", () => {
    const table = (entries: string): readonly LockedPackage[] =>
      pnpmLockPackages(`lockfileVersion: '6.0'\npackages:\n${entries}`) ?? [];
    const names = (entries: string): string[] => table(entries).map((one) => one.name);
    expect(
      table(
        `  /@agboss/core@0.1.1(zod@3.0.0)(react@18.0.0):\n    resolution: {integrity: ${SHA}}\n`,
      ),
    ).toEqual([registryCopy("@agboss/core")]);
    expect(names(`  /left-pad@1.0.0:\n    resolution: {integrity: ${SHA}}\n`)).toEqual([]);
    expect(names(`  '@agboss/core':\n    resolution: {integrity: ${SHA}}\n`)).toEqual([]);
    expect(names(`  agboss/core@1.0.0:\n    resolution: {integrity: ${SHA}}\n`)).toEqual([]);
    expect(names("  '@agboss/core@0.1.1': null\n")).toEqual([]);
    expect(names("  '@agboss/core@0.1.1': text\n")).toEqual([]);
    expect(names("  '@agboss/core@0.1.1': [1]\n")).toEqual([]);
  });

  it("a package is the project's own by its version, its directory or its tarball; no other resolution says so", () => {
    const sourceOf = (key: string, resolution: string): string | undefined =>
      pnpmLockPackages(
        `lockfileVersion: '6.0'\npackages:\n  '${key}':\n    resolution: ${resolution}\n`,
      )?.[0]?.source;
    expect(sourceOf("@agboss/core@file:../core", "{integrity: x}")).toBe("local");
    expect(sourceOf("@agboss/core@0.1.1", "{directory: ../core}")).toBe("local");
    expect(sourceOf("@agboss/core@0.1.1", "{tarball: 'file:../core.tgz'}")).toBe("local");
    expect(sourceOf("@agboss/core@0.1.1", `{integrity: ${SHA}}`)).toBe("registry");
    expect(sourceOf("@agboss/core@0.1.1", "{tarball: 'https://x/core.tgz'}")).toBe("registry");
    expect(sourceOf("@agboss/core@0.1.1", "{tarball: 5}")).toBe("registry");
    expect(sourceOf("@agboss/core@x-file:y", "{integrity: x}")).toBe("registry");
    expect(sourceOf("@agboss/core@0.1.1", "{tarball: 'x-file:../core.tgz'}")).toBe("registry");
    const bare = pnpmLockPackages(
      `lockfileVersion: '6.0'\npackages:\n  '@agboss/core@0.1.1': {}\n`,
    );
    expect(bare).toEqual([registryCopy("@agboss/core", { integrity: undefined })]);
  });

  it("v6: the dev flag of each package, only where it is true", () => {
    const dev = (flag: string): boolean | undefined =>
      pnpmLockPackages(
        `lockfileVersion: '6.0'\npackages:\n  '@agboss/core@0.1.1':\n    resolution: {integrity: ${SHA}}\n    dev: ${flag}\n`,
      )?.[0]?.developmentOnly;
    expect(dev("true")).toBe(true);
    expect(dev("false")).toBe(false);
    expect(dev("'true'")).toBe(false);
  });
});

describe("yarn.lock (Classic): what a block is", () => {
  const block = (header: string, version = "0.1.1", resolved = REGISTRY): string =>
    `${header}\n  version "${version}"\n  resolved "${resolved}"\n  integrity ${SHA}\n`;
  const read = (text: string): readonly LockedPackage[] => yarnLockPackages(text);
  const named = (text: string): string[] => read(text).map((one) => one.name);

  it("a block is what it says: name, version, integrity, source; developmentOnly is the caller's", () => {
    expect(read(block('"@agboss/core@^0.1.0":'))).toEqual([registryCopy("@agboss/core")]);
    expect(
      read(block('"@agboss/core@^0.1.0":', "0.1.1", "http://registry.example/c.tgz"))[0]?.source,
    ).toBe("registry");
    for (const resolved of ["git+https://github.com/x/y.git#abc", "file:../core", ""])
      expect(read(block('"@agboss/core@^0.1.0":', "0.1.1", resolved))[0]?.source).toBe("local");
  });

  it("a block without fields has an empty version, no integrity and is local", () => {
    expect(read('"@agboss/core@^0.1.0":\n')).toEqual([
      {
        name: "@agboss/core",
        version: "",
        integrity: undefined,
        source: "local",
        developmentOnly: false,
      },
    ]);
  });

  it("a value is read without its quotes, and keeps one inside", () => {
    expect(read('"@agboss/core@^0.1.0":\n  version "1.0"2"\n')[0]?.version).toBe('1.0"2');
    expect(read('"@agboss/core@^0.1.0":\n  version 0.1.1\n')[0]?.version).toBe("0.1.1");
    expect(read('"@agboss/core@^0.1.0":\n  version "0.1.1\n')[0]?.version).toBe("0.1.1");
    expect(read('"@agboss/core@^0.1.0":\n  version 0.1.1"\n')[0]?.version).toBe("0.1.1");
  });

  it("a header that is not a block of the scope opens none, and a block ends at the next header or blank line", () => {
    expect(
      named(`left-pad@^1.0.0:\n  version "1.0.0"\n\n${block('"@agboss/core@^0.1.0":')}`),
    ).toEqual(["@agboss/core"]);
    // a header with no colon, one with no version in its selector, a comment, an indented line
    expect(named('"@agboss/core@^0.1.0"\n  version "0.1.1"\n')).toEqual([]);
    expect(named('"@agboss/core":\n  version "0.1.1"\n')).toEqual([]);
    expect(named('# "@agboss/core@^0.1.0":\n  version "0.1.1"\n')).toEqual([]);
    expect(named('  "@agboss/core@^0.1.0":\n  version "0.1.1"\n')).toEqual([]);
    expect(named("foo:\n")).toEqual([]);
    // a field after a blank line is no field of the block
    expect(read('"@agboss/core@^0.1.0":\n  version "0.1.1"\n\n  integrity x\n')[0]?.version).toBe(
      "0.1.1",
    );
    expect(read(`"@agboss/core@^0.1.0":\n\n  version "0.1.1"\n`)[0]?.version).toBe("");
    // CRLF
    expect(read(block('"@agboss/core@^0.1.0":').replaceAll("\n", "\r\n"))).toEqual([
      registryCopy("@agboss/core"),
    ]);
  });

  it("the selectors of a header are trimmed, and the one of the scope names the block", () => {
    expect(named('"@agboss/core@0.1.1",   "@agboss/core@^0.1.0":\n')).toEqual(["@agboss/core"]);
    expect(named('left-pad@^1.0.0, "@agboss/core@^0.1.0":\n')).toEqual(["@agboss/core"]);
    expect(named('foo, "@agboss/core@^0.1.0":\n')).toEqual(["@agboss/core"]);
    expect(named('"@agboss/core@^0.1.0", left-pad@^1.0.0:\n')).toEqual(["@agboss/core"]);
    expect(named("left-pad@^1.0.0, right-pad@^1.0.0:\n")).toEqual([]);
  });

  it("an alias is in either direction, in any selector of the header, and needs no version", () => {
    const sourceOf = (header: string): [string, string][] =>
      read(`${header}\n  version "0.1.1"\n`).map((one) => [one.name, one.source]);
    expect(sourceOf('"harmless@npm:@agboss/core@^0.1.0":')).toEqual([["@agboss/core", "alias"]]);
    expect(sourceOf('"@agboss/core@npm:evil@^1":')).toEqual([["@agboss/core", "alias"]]);
    expect(sourceOf("harmless@npm:@agboss/core:")).toEqual([["@agboss/core", "alias"]]);
    expect(sourceOf('"@agboss/core@^0.1.0", "harmless@npm:@agboss/core@^0.1.0":')).toEqual([
      ["@agboss/core", "alias"],
    ]);
    expect(sourceOf('"harmless@npm:@agboss/core@^0.1.0", "@agboss/core@^0.1.0":')).toEqual([
      ["@agboss/core", "alias"],
    ]);
    expect(sourceOf('"@agboss/core@npm:@agboss/core@^0.1.0":')).toEqual([
      ["@agboss/core", "local"],
    ]);
    expect(sourceOf('"left-pad@npm:right-pad@^1":')).toEqual([]);
  });

  it("the last block counts with or without the end of its line; a comment inside a block does not end it", () => {
    const body = `"@agboss/core@^0.1.0":\n  version "0.1.1"\n  integrity ${SHA}`;
    expect(read(body)).toEqual([registryCopy("@agboss/core", { source: "local" })]);
    expect(read(`${body}\n`)).toEqual([registryCopy("@agboss/core", { source: "local" })]);
    const withComment = `"@agboss/core@^0.1.0":\n  version "0.1.1"\n# a note\n  integrity ${SHA}\n`;
    expect(read(withComment)[0]?.integrity).toBe(SHA);
    expect(
      read(`"@agboss/core@^0.1.0":\n  version "0.1.1"\n# a note #\n  integrity ${SHA}\n`)[0]
        ?.integrity,
    ).toBe(SHA);
  });

  it("a quote inside a selector is part of the name", () => {
    expect(named('"@agboss/co"re@^0.1.0":\n')).toEqual(['@agboss/co"re']);
  });

  it("Berry's marker is a line of its own", () => {
    expect(isBerryLock("__metadata:\n  version: 8\n")).toBe(true);
    expect(isBerryLock("# x\n\n__metadata:\n")).toBe(true);
    expect(isBerryLock("  __metadata:\n")).toBe(false);
    expect(isBerryLock("x __metadata:\n")).toBe(false);
    expect(isBerryLock("# yarn lockfile v1\n")).toBe(false);
  });
});
