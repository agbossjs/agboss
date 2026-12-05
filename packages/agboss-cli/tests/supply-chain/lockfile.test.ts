/**
 * #1485 — the `@agboss/*` packages a lockfile resolves, from the three formats the gate reads (package-lock.json
 * v2/v3, pnpm-lock.yaml v6/v9, Yarn Classic) and the project's own package.json. What is read is what
 * `agboss build` digests: the nearest lockfile, in the same order.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nearestLockfile, readLockfile } from "../../src/supply-chain/lockfile.js";
import type { LockedPackage } from "../../src/supply-chain/lockfile-types.js";

const SHA = `sha512-${"A".repeat(86)}==`;
const SHA2 = `sha512-${"B".repeat(86)}==`;
const REGISTRY = "https://registry.npmjs.org/@agboss/core/-/core-0.1.1.tgz";

function project(files: Record<string, string | object>): string {
  const dir = mkdtempSync(join(tmpdir(), "agboss-lock-"));
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
}

function packagesOf(dir: string): readonly LockedPackage[] {
  const read = readLockfile(dir);
  if (read.kind !== "read") throw new Error(`expected a lockfile, got ${read.kind}`);
  return read.packages;
}

const byName = (packages: readonly LockedPackage[], name: string) =>
  packages.filter((one) => one.name === name);

describe("package-lock.json", () => {
  const lock = (packages: object, version = 3) => ({ lockfileVersion: version, packages });

  it("reads a registry package with its integrity; a copy reached by development dependencies only is development-only", () => {
    const dir = project({
      "package.json": {
        dependencies: { "@agboss/core": "0.1.1" },
        devDependencies: { "@agboss/cli": "0.1.1" },
      },
      "package-lock.json": lock({
        "": {},
        "node_modules/@agboss/core": { version: "0.1.1", resolved: REGISTRY, integrity: SHA },
        "node_modules/@agboss/cli": {
          version: "0.1.1",
          resolved: REGISTRY,
          integrity: SHA2,
          dev: true,
        },
        "node_modules/left-pad": { version: "1.0.0", resolved: REGISTRY, integrity: SHA },
      }),
    });
    expect(packagesOf(dir)).toEqual([
      {
        name: "@agboss/core",
        version: "0.1.1",
        integrity: SHA,
        source: "registry",
        developmentOnly: false,
      },
      {
        name: "@agboss/cli",
        version: "0.1.1",
        integrity: SHA2,
        source: "registry",
        developmentOnly: true,
      },
    ]);
  });

  it("a dev flag does not make a package development-only when package.json installs it for production too", () => {
    const dir = project({
      "package.json": { dependencies: { "@agboss/cli": "0.1.1" } },
      "package-lock.json": lock({
        "node_modules/@agboss/cli": {
          version: "0.1.1",
          resolved: REGISTRY,
          integrity: SHA,
          dev: true,
        },
      }),
    });
    expect(byName(packagesOf(dir), "@agboss/cli")[0]?.developmentOnly).toBe(false);
  });

  it("a workspace link, a file: path and a package with no tarball URL are local", () => {
    const dir = project({
      "package.json": {},
      "package-lock.json": lock({
        "node_modules/@agboss/core": { resolved: "packages/agboss", link: true },
        "node_modules/@agboss/cli": { version: "0.1.1", resolved: "file:../cli", integrity: SHA },
        "node_modules/@agboss/redis": { version: "0.1.1" },
        "node_modules/@agboss/mongodb": {
          version: "0.1.1",
          resolved: "git+ssh://git@github.com/x/y.git#abc",
          integrity: SHA,
        },
      }),
    });
    expect(packagesOf(dir).map((one) => [one.name, one.source])).toEqual([
      ["@agboss/core", "local"],
      ["@agboss/cli", "local"],
      ["@agboss/redis", "local"],
      ["@agboss/mongodb", "local"],
    ]);
  });

  it("an alias installs the package it names", () => {
    const dir = project({
      "package.json": {},
      "package-lock.json": lock({
        "node_modules/harmless": {
          name: "@agboss/core",
          version: "0.1.1",
          resolved: REGISTRY,
          integrity: SHA,
        },
      }),
    });
    expect(packagesOf(dir).map((one) => one.name)).toEqual(["@agboss/core"]);
  });

  it("nested copies are found; a name at one version in two places is one package, development-only only if both are", () => {
    const dir = project({
      "package.json": {},
      "package-lock.json": lock({
        "node_modules/a/node_modules/@agboss/core": {
          version: "0.1.1",
          resolved: REGISTRY,
          integrity: SHA,
          dev: true,
        },
        "node_modules/@agboss/core": { version: "0.1.1", resolved: REGISTRY, integrity: SHA },
      }),
    });
    expect(packagesOf(dir)).toEqual([
      {
        name: "@agboss/core",
        version: "0.1.1",
        integrity: SHA,
        source: "registry",
        developmentOnly: false,
      },
    ]);
  });

  it("two copies at one version that pin different bytes pin none", () => {
    const dir = project({
      "package.json": {},
      "package-lock.json": lock({
        "node_modules/@agboss/core": { version: "0.1.1", resolved: REGISTRY, integrity: SHA },
        "node_modules/x/node_modules/@agboss/core": {
          version: "0.1.1",
          resolved: REGISTRY,
          integrity: SHA2,
        },
      }),
    });
    expect(packagesOf(dir)[0]?.integrity).toBeUndefined();
  });

  it("an integrity that is not sha512 is none", () => {
    const dir = project({
      "package.json": {},
      "package-lock.json": lock({
        "node_modules/@agboss/core": {
          version: "0.1.1",
          resolved: REGISTRY,
          integrity: "sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        },
      }),
    });
    expect(packagesOf(dir)[0]?.integrity).toBeUndefined();
  });

  it("version 2 is read; version 1 and a file that is not JSON are not", () => {
    expect(
      packagesOf(
        project({
          "package.json": {},
          "package-lock.json": lock(
            {
              "node_modules/@agboss/core": { version: "0.1.1", resolved: REGISTRY, integrity: SHA },
            },
            2,
          ),
        }),
      ),
    ).toHaveLength(1);
    expect(
      readLockfile(
        project({
          "package.json": {},
          "package-lock.json": { lockfileVersion: 1, dependencies: {} },
        }),
      ),
    ).toMatchObject({ kind: "unsupported", reason: "the lockfile's version is not supported" });
    expect(
      readLockfile(project({ "package.json": {}, "package-lock.json": "{ not json" })),
    ).toMatchObject({ kind: "unsupported", reason: "the lockfile is not readable" });
  });

  it("a lockfile with no package of the scope has none", () => {
    expect(
      packagesOf(
        project({
          "package.json": {},
          "package-lock.json": lock({ "node_modules/left-pad": { version: "1.0.0" } }),
        }),
      ),
    ).toEqual([]);
  });
});

describe("pnpm-lock.yaml", () => {
  const v9 = `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '@agboss/core':
        specifier: 0.1.1
        version: 0.1.1
    devDependencies:
      '@agboss/cli':
        specifier: 0.1.1
        version: 0.1.1
      '@agboss/postgres':
        specifier: workspace:*
        version: link:../postgres
packages:
  '@agboss/core@0.1.1':
    resolution: {integrity: ${SHA}}
  '@agboss/cli@0.1.1':
    resolution: {integrity: ${SHA2}}
  '@agboss/redis@0.1.1':
    resolution: {integrity: ${SHA}}
snapshots:
  '@agboss/core@0.1.1': {}
`;

  it("v9: the importers decide development-only; a package reached through another stays false; a link is local", () => {
    const dir = project({ "package.json": {}, "pnpm-lock.yaml": v9 });
    expect(packagesOf(dir)).toEqual([
      {
        name: "@agboss/core",
        version: "0.1.1",
        integrity: SHA,
        source: "registry",
        developmentOnly: false,
      },
      {
        name: "@agboss/cli",
        version: "0.1.1",
        integrity: SHA2,
        source: "registry",
        developmentOnly: true,
      },
      {
        name: "@agboss/redis",
        version: "0.1.1",
        integrity: SHA,
        source: "registry",
        developmentOnly: false,
      },
      {
        name: "@agboss/postgres",
        version: "",
        integrity: undefined,
        source: "local",
        developmentOnly: false,
      },
    ]);
  });

  it("v9: a package an importer installs for production too is not development-only", () => {
    const text = v9.replace(
      "    devDependencies:",
      "    optionalDependencies:\n      '@agboss/cli':\n        specifier: 0.1.1\n        version: 0.1.1\n    devDependencies:",
    );
    expect(
      byName(packagesOf(project({ "package.json": {}, "pnpm-lock.yaml": text })), "@agboss/cli")[0]
        ?.developmentOnly,
    ).toBe(false);
  });

  it("an importer's alias is never taken for the package: either direction", () => {
    const text = (entry: string) => `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
${entry}
packages:
  '@agboss/core@0.1.1':
    resolution: {integrity: ${SHA}}
`;
    for (const entry of [
      "      harmless:\n        specifier: npm:@agboss/core@0.1.1\n        version: '@agboss/core@0.1.1'",
      "      '@agboss/core':\n        specifier: npm:evil@1.0.0\n        version: evil@1.0.0",
    ]) {
      const found = packagesOf(project({ "package.json": {}, "pnpm-lock.yaml": text(entry) }));
      expect(
        found.map((one) => [one.name, one.source]),
        entry,
      ).toEqual([["@agboss/core", "alias"]]);
    }
  });

  it("a link is local even where a registry copy of the same name is in the lockfile", () => {
    const text = v9
      .replace("'@agboss/postgres':", "'@agboss/redis':")
      .replace("link:../postgres", "link:../redis");
    const found = packagesOf(project({ "package.json": {}, "pnpm-lock.yaml": text }));
    expect(
      byName(found, "@agboss/redis")
        .map((one) => one.source)
        .sort(),
    ).toEqual(["local", "registry"]);
  });

  it("v6 keys, peer suffixes and the per-package dev flag", () => {
    const text = `lockfileVersion: '6.0'
packages:
  /@agboss/core@0.1.1(zod@4.0.0):
    resolution: {integrity: ${SHA}}
    dev: false
  /@agboss/cli@0.1.1:
    resolution: {integrity: ${SHA2}}
    dev: true
`;
    expect(
      packagesOf(project({ "package.json": {}, "pnpm-lock.yaml": text })).map((one) => [
        one.name,
        one.version,
        one.developmentOnly,
      ]),
    ).toEqual([
      ["@agboss/core", "0.1.1", false],
      ["@agboss/cli", "0.1.1", true],
    ]);
  });

  it("a directory, a file: version and a file: tarball are local", () => {
    const text = `lockfileVersion: '9.0'
packages:
  '@agboss/core@file:../core':
    resolution: {directory: ../core, type: directory}
  '@agboss/cli@0.1.1':
    resolution: {tarball: 'file:../cli.tgz'}
  '@agboss/redis@0.1.1':
    resolution: {directory: ../redis, type: directory}
`;
    expect(
      packagesOf(project({ "package.json": {}, "pnpm-lock.yaml": text })).map((one) => one.source),
    ).toEqual(["local", "local", "local"]);
  });

  it("other versions, and text that is not a lockfile, are not read", () => {
    expect(
      readLockfile(project({ "package.json": {}, "pnpm-lock.yaml": "lockfileVersion: 5.4\n" })),
    ).toMatchObject({ kind: "unsupported" });
    expect(
      readLockfile(project({ "package.json": {}, "pnpm-lock.yaml": "just text" })),
    ).toMatchObject({ kind: "unsupported" });
    expect(readLockfile(project({ "package.json": {}, "pnpm-lock.yaml": "a: [1" }))).toMatchObject({
      kind: "unsupported",
      reason: "the lockfile is not readable",
    });
  });
});

describe("yarn.lock (Classic)", () => {
  const yarn = `# yarn lockfile v1


"@agboss/core@0.1.1", "@agboss/core@^0.1.0":
  version "0.1.1"
  resolved "https://registry.yarnpkg.com/@agboss/core/-/core-0.1.1.tgz#abc"
  integrity ${SHA}

"@agboss/cli@0.1.1":
  version "0.1.1"
  resolved "https://registry.yarnpkg.com/@agboss/cli/-/cli-0.1.1.tgz#abc"
  integrity ${SHA2}

left-pad@^1.0.0:
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/left-pad/-/left-pad-1.0.0.tgz#abc"
  integrity ${SHA}

"@agboss/redis@file:../redis":
  version "0.1.1"
  resolved "file:../redis"
`;

  it("reads the blocks of the scope; development-only comes from package.json alone", () => {
    const dir = project({
      "package.json": {
        dependencies: { "@agboss/core": "^0.1.0" },
        devDependencies: { "@agboss/cli": "0.1.1" },
      },
      "yarn.lock": yarn,
    });
    expect(packagesOf(dir)).toEqual([
      {
        name: "@agboss/core",
        version: "0.1.1",
        integrity: SHA,
        source: "registry",
        developmentOnly: false,
      },
      {
        name: "@agboss/cli",
        version: "0.1.1",
        integrity: SHA2,
        source: "registry",
        developmentOnly: true,
      },
      {
        name: "@agboss/redis",
        version: "0.1.1",
        integrity: undefined,
        source: "local",
        developmentOnly: false,
      },
    ]);
  });

  it("a package package.json does not list is not development-only: ambiguous is false", () => {
    expect(
      packagesOf(project({ "package.json": {}, "yarn.lock": yarn })).every(
        (one) => !one.developmentOnly,
      ),
    ).toBe(true);
  });

  it("an alias is the package it names", () => {
    const text = `"harmless@npm:@agboss/core@^0.1.0":
  version "0.1.1"
  resolved "https://registry.yarnpkg.com/@agboss/core/-/core-0.1.1.tgz#abc"
  integrity ${SHA}
`;
    expect(
      packagesOf(project({ "package.json": {}, "yarn.lock": text })).map((one) => one.name),
    ).toEqual(["@agboss/core"]);
  });

  it("Yarn Berry's format is outside 0.1.2", () => {
    expect(
      readLockfile(project({ "package.json": {}, "yarn.lock": "__metadata:\n  version: 8\n" })),
    ).toMatchObject({
      kind: "unsupported",
      reason: "Yarn Berry's lockfile format is not supported",
    });
  });
});

describe("what package.json says of the project's own packages", () => {
  it.each([
    "workspace:*",
    "file:../core",
    "link:../core",
    "git+https://github.com/x/core.git",
    "agbossjs/agboss",
    "https://example.com/core.tgz",
    "../core",
  ])(
    "%s is local even where the lockfile (Yarn's has no workspaces) does not list it",
    (specifier) => {
      const dir = project({
        "package.json": { dependencies: { "@agboss/core": specifier } },
        "yarn.lock": "# yarn lockfile v1\n",
      });
      expect(packagesOf(dir)).toEqual([
        {
          name: "@agboss/core",
          version: "",
          integrity: undefined,
          source: "local",
          developmentOnly: false,
        },
      ]);
    },
  );

  it.each(["^0.1.1", "0.1.1", "latest", "npm:@agboss/core@0.1.1", ">=0.1.0 <0.2.0"])(
    "%s is a registry version",
    (specifier) => {
      const dir = project({
        "package.json": { dependencies: { "@agboss/core": specifier } },
        "yarn.lock": "# yarn lockfile v1\n",
      });
      expect(packagesOf(dir)).toEqual([]);
    },
  );

  it.each([
    ["harmless", "npm:@agboss/core@0.1.1"],
    ["@agboss/core", "npm:evil@1.0.0"],
  ])("%s: %s is an alias, named by package.json whatever the lockfile says", (name, specifier) => {
    const dir = project({
      "package.json": { dependencies: { [name]: specifier } },
      "yarn.lock": "# yarn lockfile v1\n",
    });
    expect(packagesOf(dir).map((one) => [one.name, one.source])).toEqual([
      ["@agboss/core", "alias"],
    ]);
  });

  it("a package.json that cannot be read declares nothing", () => {
    expect(
      packagesOf(project({ "package.json": "{ no", "yarn.lock": yarnOne() }))[0]?.developmentOnly,
    ).toBe(false);
  });
});

describe("which lockfile", () => {
  it("npm-shrinkwrap.json is npm's lockfile, read as one", () => {
    const dir = project({
      "package.json": {},
      "npm-shrinkwrap.json": {
        lockfileVersion: 3,
        packages: {
          "node_modules/@agboss/core": { version: "0.1.1", resolved: REGISTRY, integrity: SHA },
        },
      },
    });
    expect(packagesOf(dir)).toHaveLength(1);
  });

  it("Bun's lockfiles are not supported", () => {
    for (const name of ["bun.lock", "bun.lockb"])
      expect(readLockfile(project({ "package.json": {}, [name]: "x" }))).toMatchObject({
        kind: "unsupported",
        reason: "Bun's lockfile format is not supported",
      });
  });

  it.each(["npm-shrinkwrap.json", "bun.lock", "bun.lockb", "pnpm-lock.yaml"])(
    "%s beside a package-lock.json is not read: which one the install used is not known",
    (other) => {
      const dir = project({
        "package.json": {},
        "package-lock.json": { lockfileVersion: 3, packages: {} },
        [other]: "x",
      });
      expect(readLockfile(dir)).toMatchObject({
        kind: "unsupported",
        reason: expect.stringContaining("more than one lockfile"),
      });
    },
  );

  it("two formats side by side are not read: which one the install used is not known", () => {
    const dir = project({
      "package.json": {},
      "package-lock.json": { lockfileVersion: 3, packages: {} },
      "yarn.lock": "# yarn lockfile v1\n",
    });
    expect(readLockfile(dir)).toMatchObject({
      kind: "unsupported",
      reason: expect.stringContaining("more than one lockfile"),
    });
  });

  it("none: the project has none", () => {
    expect(readLockfile(mkdtempSync(join(tmpdir(), "agboss-nolock-")))).toEqual({ kind: "none" });
  });

  it("the nearest one from the root up, package-lock.json before pnpm-lock.yaml before yarn.lock", () => {
    const dir = project({
      "package.json": {},
      "yarn.lock": "# yarn lockfile v1\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    });
    expect(nearestLockfile(dir)).toBe(join(dir, "pnpm-lock.yaml"));
    writeFileSync(join(dir, "package-lock.json"), "{}");
    expect(nearestLockfile(dir)).toBe(join(dir, "package-lock.json"));
  });

  it("a workspace's folder finds the lockfile of the repository above it", () => {
    const dir = project({
      "package.json": {},
      "package-lock.json": { lockfileVersion: 3, packages: {} },
    });
    mkdirSync(join(dir, "apps", "desk"), { recursive: true });
    expect(nearestLockfile(join(dir, "apps", "desk"))).toBe(join(dir, "package-lock.json"));
  });
});

function yarnOne(): string {
  return `"@agboss/cli@0.1.1":\n  version "0.1.1"\n  resolved "https://registry.yarnpkg.com/@agboss/cli/-/cli-0.1.1.tgz#a"\n  integrity ${SHA}\n`;
}
