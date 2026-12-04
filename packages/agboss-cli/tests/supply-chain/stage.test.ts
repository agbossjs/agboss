/**
 * #1485 — the supply-chain stage over a project's lockfile: every `@agboss/*` package verified (against the
 * recorded releases) or covered by a signed, unexpired exception, and what it found sealed as
 * `packageProvenance`. Everything else is a problem and stops the gate.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { supplyChainOf, type AllowedPackage } from "../../src/supply-chain/stage.js";
import { installRecorded, NOW, ports, recorded, recordedRegistry } from "./recorded.js";

const REGISTRY_URL = (name: string) => `https://registry.npmjs.org/${name}/-/x-0.1.1.tgz`;

function lock(
  names: readonly string[],
  over: Record<string, object> = {},
  dev: readonly string[] = [],
): string {
  const packages: Record<string, object> = {};
  for (const name of names) {
    const one = recorded.packages[name];
    packages[`node_modules/${name}`] = {
      version: "0.1.1",
      resolved: REGISTRY_URL(name),
      integrity: one?.integrity,
      ...(dev.includes(name) ? { dev: true } : {}),
      ...(over[name] ?? {}),
    };
  }
  return JSON.stringify({ lockfileVersion: 3, packages });
}

function project(lockText: string | undefined, declared: object = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "agboss-stage-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify(declared));
  if (lockText !== undefined) {
    writeFileSync(join(dir, "package-lock.json"), lockText);
    // the project is installed from its lockfile: every registry package it names is in its node_modules
    try {
      const table = (
        JSON.parse(lockText) as {
          packages: Record<string, { resolved?: string; integrity?: string }>;
        }
      ).packages;
      for (const [key, entry] of Object.entries(table))
        if (
          key.startsWith("node_modules/@agboss/") &&
          recorded.packages[key.slice(13)] !== undefined &&
          entry.integrity !== undefined &&
          entry.resolved?.startsWith("https://") === true
        )
          installRecorded(dir, key.slice(13), { integrity: entry.integrity });
    } catch {
      // a lockfile that is not JSON installs nothing
    }
  }
  return dir;
}

const run = (root: string, allowed: readonly AllowedPackage[] = [], world = recordedRegistry()) =>
  supplyChainOf({ root, allowed, registry: undefined, ports: world });

const FUTURE = "2027-01-01T00:00:00Z";
const PAST = "2026-01-01T00:00:00Z";

describe("every package verified", () => {
  it("seals each package, sorted by name, with its commit and whether it is development-only", async () => {
    const dir = project(
      lock(["@agboss/redis", "@agboss/core", "@agboss/cli"], {}, ["@agboss/cli"]),
      { devDependencies: { "@agboss/cli": "0.1.1" } },
    );
    const result = await run(dir);
    expect(result.problems).toEqual([]);
    expect(Object.keys(result.provenance.packages)).toEqual([
      "@agboss/cli",
      "@agboss/core",
      "@agboss/redis",
    ]);
    expect(result.provenance.packages["@agboss/cli"]).toMatchObject({
      developmentOnly: true,
      status: "verified",
      verifiedAt: NOW.toISOString(),
    });
    expect(result.provenance.packages["@agboss/core"]).toMatchObject({
      developmentOnly: false,
      repository: "https://github.com/agbossjs/agboss",
    });
    expect(result.provenance.packages["@agboss/redis"]).toMatchObject({
      repository: "https://github.com/agbossjs/redis",
    });
  });

  it("asks the registry it is given", async () => {
    const world = recordedRegistry();
    const result = await supplyChainOf({
      root: project(lock(["@agboss/core"])),
      allowed: [],
      registry: "https://mirror.example/npm",
      ports: world,
    });
    expect(result.problems).toHaveLength(1);
    expect(world.urls).toEqual([
      "https://mirror.example/npm/-/npm/v1/attestations/@agboss%2Fcore@0.1.1",
    ]);
  });
});

describe("it fails closed", () => {
  it("no lockfile", async () => {
    const result = await run(project(undefined));
    expect(result.problems).toEqual([
      {
        code: "supply-chain.provenance-missing",
        message: "the project has no lockfile to verify the framework's packages from",
      },
    ]);
    expect(result.provenance.packages).toEqual({});
  });

  it("a lockfile format it cannot read", async () => {
    const result = await run(project("{ nope"));
    expect(result.problems[0]).toMatchObject({ code: "supply-chain.provenance-missing" });
    expect(result.problems[0]?.message).toContain("cannot be verified");
  });

  it("a lockfile with no package of the scope: the framework itself is not accounted for", async () => {
    const result = await run(project(lock([])));
    expect(result.problems[0]?.message).toContain("resolves no @agboss/* package");
  });

  it("one package unverified stops the stage and seals nothing it did not verify", async () => {
    const dir = project(
      lock(["@agboss/core", "@agboss/cli"], {
        "@agboss/cli": { integrity: recorded.packages["@agboss/core"]?.integrity },
      }),
    );
    const result = await run(dir);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatchObject({ code: "supply-chain.provenance-mismatch" });
    expect(Object.keys(result.provenance.packages)).toEqual(["@agboss/core"]);
  });

  it("a package locked at two versions cannot be sealed under one name", async () => {
    const text = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "node_modules/@agboss/core": {
          version: "0.1.1",
          resolved: REGISTRY_URL("@agboss/core"),
          integrity: recorded.packages["@agboss/core"]?.integrity,
        },
        "node_modules/a/node_modules/@agboss/core": {
          version: "0.1.0",
          resolved: REGISTRY_URL("@agboss/core"),
          integrity: recorded.packages["@agboss/core"]?.integrity,
        },
      },
    });
    const world = recordedRegistry();
    const result = await run(project(text), [], world);
    expect(result.problems).toEqual([
      {
        code: "supply-chain.provenance-mismatch",
        message:
          "@agboss/core is locked at more than one version: the build can be attested with one",
      },
    ]);
    expect(world.urls).toEqual([]);
  });

  it("a workspace package is unverified-local-package, and never fetched", async () => {
    const world = recordedRegistry();
    const result = await run(
      project(
        lock(["@agboss/core"], { "@agboss/core": { resolved: "packages/agboss", link: true } }),
      ),
      [],
      world,
    );
    expect(result.problems).toEqual([
      expect.objectContaining({ code: "supply-chain.unverified-local-package" }),
    ]);
    expect(world.urls).toEqual([]);
  });

  it("a registry that is down is a failure for every package, never a pass", async () => {
    const result = await run(
      project(lock(["@agboss/core", "@agboss/redis"])),
      [],
      ports(() => ({ kind: "failed", reason: "network error" })),
    );
    expect(result.problems.map((one) => one.code)).toEqual([
      "supply-chain.provenance-missing",
      "supply-chain.provenance-missing",
    ]);
  });
});

describe("a signed exception for an air-gapped mirror", () => {
  const stripped = () => ports(() => ({ kind: "absent" }));

  it("seals the package as overridden, with the reason and nothing it did not verify", async () => {
    const dir = project(lock(["@agboss/core"]));
    const result = await run(
      dir,
      [{ packageName: "@agboss/core", reason: "mirror strips bundles", expiresAt: FUTURE }],
      stripped(),
    );
    expect(result.problems).toEqual([]);
    expect(result.provenance.packages["@agboss/core"]).toEqual({
      version: "0.1.1",
      integrity: recorded.packages["@agboss/core"]?.integrity,
      developmentOnly: false,
      status: "overridden",
      repository: "https://github.com/agbossjs/agboss",
      workflow: ".github/workflows/release.yml",
      commitHash: "none",
      transparencyLogEntry: "none",
      verifiedAt: NOW.toISOString(),
      overrideReason: "mirror strips bundles",
    });
  });

  it("an exception with no expiry stands", async () => {
    const result = await run(
      project(lock(["@agboss/core"])),
      [{ packageName: "@agboss/core", reason: "r" }],
      stripped(),
    );
    expect(result.problems).toEqual([]);
  });

  it("an expired exception is no exception, and the failure says it expired", async () => {
    const result = await run(
      project(lock(["@agboss/core"])),
      [{ packageName: "@agboss/core", reason: "r", expiresAt: PAST }],
      stripped(),
    );
    expect(result.problems[0]?.message).toContain("its signed override has expired");
  });

  it("an exception expiring at this very instant has expired", async () => {
    const result = await run(
      project(lock(["@agboss/core"])),
      [{ packageName: "@agboss/core", reason: "r", expiresAt: NOW.toISOString() }],
      stripped(),
    );
    expect(result.problems).toHaveLength(1);
  });

  it("covers the package it names and no other", async () => {
    const result = await run(
      project(lock(["@agboss/core", "@agboss/redis"])),
      [{ packageName: "@agboss/core", reason: "r" }],
      stripped(),
    );
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]?.message).toContain("@agboss/redis");
  });

  it("covers a workspace package and one with no attestation", async () => {
    const dir = project(
      lock(["@agboss/core", "@agboss/redis"], {
        "@agboss/core": { resolved: "packages/agboss", link: true },
      }),
    );
    const result = await run(
      dir,
      [
        { packageName: "@agboss/core", reason: "ours" },
        { packageName: "@agboss/redis", reason: "mirror strips bundles" },
      ],
      stripped(),
    );
    expect(result.problems).toEqual([]);
    expect(result.provenance.packages["@agboss/core"]).toMatchObject({
      status: "overridden",
      version: "0.1.1",
    });
  });

  it("never covers tamper evidence: wrong bytes, a replayed bundle, an alias, a missing integrity", async () => {
    const other = recorded.packages["@agboss/core"]?.integrity;
    const wrongBytes = project(lock(["@agboss/redis"], { "@agboss/redis": { integrity: other } }));
    const noIntegrity = project(
      lock(["@agboss/redis"], { "@agboss/redis": { integrity: undefined } }),
    );
    const aliased = project(lock(["@agboss/redis"], { "@agboss/redis": { name: "evil" } }));
    const allow = [{ packageName: "@agboss/redis", reason: "r" }];
    for (const dir of [wrongBytes, noIntegrity, aliased]) {
      const result = await run(dir, allow);
      expect(result.problems.map((one) => one.code)).toEqual(["supply-chain.provenance-mismatch"]);
      expect(result.provenance.packages).toEqual({});
    }
  });

  it("a package that verifies is sealed verified even when an exception names it", async () => {
    const result = await run(project(lock(["@agboss/core"])), [
      { packageName: "@agboss/core", reason: "r" },
    ]);
    expect(result.provenance.packages["@agboss/core"]).toMatchObject({ status: "verified" });
    expect(result.provenance.packages["@agboss/core"]).not.toHaveProperty("overrideReason");
  });

  it("an unresolved workspace version and a package with no integrity are sealed as what they are", async () => {
    const dir = project(JSON.stringify({ lockfileVersion: 3, packages: {} }), {
      dependencies: { "@agboss/core": "workspace:*" },
    });
    const result = await run(dir, [{ packageName: "@agboss/core", reason: "ours" }]);
    expect(result.provenance.packages["@agboss/core"]).toMatchObject({
      version: "unresolved",
      integrity: "none",
      status: "overridden",
    });
  });

  it("a package of the scope the table does not know is overridden with no repository", async () => {
    const dir = project(lock(["@agboss/core"], {}, []).replace("@agboss/core", "@agboss/unlisted"));
    const result = await run(dir, [{ packageName: "@agboss/unlisted", reason: "r" }]);
    expect(result.provenance.packages["@agboss/unlisted"]).toMatchObject({
      repository: "none",
      workflow: "none",
    });
  });
});

describe("the installed tree is held to what was verified", () => {
  const bare = () => project(lock(["@agboss/core"]));
  const stale = (dir: string): void => {
    rmSync(join(dir, "node_modules"), { recursive: true });
  };

  it("a package the lockfile names that is not installed is refused, fail closed", async () => {
    const dir = bare();
    stale(dir);
    expect((await run(dir)).problems).toEqual([
      expect.objectContaining({
        code: "supply-chain.provenance-mismatch",
        message: expect.stringContaining("not installed where the application resolves it"),
      }),
    ]);
  });

  it("a development-only package may not be installed", async () => {
    const dir = project(lock(["@agboss/cli"], {}, ["@agboss/cli"]), {
      devDependencies: { "@agboss/cli": "0.1.1" },
    });
    stale(dir);
    expect((await run(dir)).problems).toEqual([]);
  });

  it("another version installed", async () => {
    const dir = bare();
    installRecorded(dir, "@agboss/core", { version: "0.1.2" });
    expect((await run(dir)).problems[0]?.message).toContain("0.1.2 is what is installed");
  });

  it("an install record pinning other bytes, or none, or a link", async () => {
    for (const [options, why] of [
      [{ integrity: recorded.packages["@agboss/cli"]?.integrity }, "pins other bytes"],
      [{ record: false }, "keeps no record"],
      [{ integrity: null }, "keeps no record"],
    ] as const) {
      const dir = bare();
      stale(dir);
      installRecorded(dir, "@agboss/core", options);
      expect((await run(dir)).problems[0]?.message, why).toContain(why);
    }
  });

  it("an unreadable package.json", async () => {
    const dir = bare();
    writeFileSync(join(dir, "node_modules", "@agboss", "core", "package.json"), "{ no");
    expect((await run(dir)).problems[0]?.message).toContain("cannot be read");
  });

  it("an overridden package is not held to bytes nobody verified", async () => {
    const dir = bare();
    stale(dir);
    installRecorded(dir, "@agboss/core", { version: "9.9.9" });
    const result = await run(
      dir,
      [{ packageName: "@agboss/core", reason: "r" }],
      ports(() => ({ kind: "absent" })),
    );
    expect(result.problems).toEqual([]);
  });
});

describe("a signed exception for a workspace package seals the version start will compare", () => {
  const local = (installed: string | undefined) => {
    const dir = project(JSON.stringify({ lockfileVersion: 3, packages: {} }), {
      dependencies: { "@agboss/core": "workspace:*" },
    });
    if (installed !== undefined)
      installRecorded(dir, "@agboss/core", { version: installed, record: false });
    return dir;
  };

  it("the installed version, not a placeholder", async () => {
    const result = await run(local("0.1.2"), [{ packageName: "@agboss/core", reason: "ours" }]);
    expect(result.provenance.packages["@agboss/core"]).toMatchObject({
      status: "overridden",
      version: "0.1.2",
    });
  });

  it("a placeholder only where nothing is installed", async () => {
    const result = await run(local(undefined), [{ packageName: "@agboss/core", reason: "ours" }]);
    expect(result.provenance.packages["@agboss/core"]).toMatchObject({ version: "unresolved" });
  });
});
