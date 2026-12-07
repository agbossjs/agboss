/**
 * #1485 — the edges of the stage: the order of what is sealed, what a message says of a package nothing excuses
 * and what it says of one whose exception ran out, which copies of a name count as a second version, and what a
 * failed stage holds.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { supplyChainOf } from "../../src/supply-chain/stage.js";
import { installRecorded, ports, recorded, recordedRegistry } from "./recorded.js";

const URL_OF = (name: string): string => `https://registry.npmjs.org/${name}/-/x-0.1.1.tgz`;
const entryOf = (name: string, over: object = {}): object => ({
  version: "0.1.1",
  resolved: URL_OF(name),
  integrity: recorded.packages[name]?.integrity,
  ...over,
});

function project(packages: Record<string, object>, installed: readonly string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "agboss-stage-edge-"));
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
  for (const name of installed) installRecorded(dir, name);
  return dir;
}

const absent = () => ports(() => ({ kind: "absent" }));

describe("what is sealed", () => {
  it("is in the order of the names, whatever the order of the lockfile", async () => {
    const names = ["@agboss/core", "@agboss/redis", "@agboss/cli"];
    const dir = project(
      Object.fromEntries(names.map((name) => [`node_modules/${name}`, entryOf(name)])),
      names,
    );
    const result = await supplyChainOf({
      root: dir,
      allowed: [],
      registry: undefined,
      ports: recordedRegistry(),
    });
    expect(result.problems).toEqual([]);
    expect(Object.keys(result.provenance.packages)).toEqual([
      "@agboss/cli",
      "@agboss/core",
      "@agboss/redis",
    ]);
  });

  it("a package locked at two versions holds nothing and is the only problem", async () => {
    const dir = project({
      "node_modules/@agboss/core": entryOf("@agboss/core"),
      "node_modules/a/node_modules/@agboss/core": entryOf("@agboss/core", { version: "0.1.0" }),
      "node_modules/@agboss/redis": entryOf("@agboss/redis"),
    });
    expect(
      await supplyChainOf({
        root: dir,
        allowed: [],
        registry: undefined,
        ports: recordedRegistry(),
      }),
    ).toEqual({
      provenance: { packages: {} },
      problems: [
        {
          code: "supply-chain.provenance-mismatch",
          message:
            "@agboss/core is locked at more than one version: the build can be attested with one",
        },
      ],
    });
  });

  it("a registry copy beside a copy of the project's own is not a second version", async () => {
    const dir = project(
      {
        "node_modules/@agboss/core": entryOf("@agboss/core"),
        "node_modules/a/node_modules/@agboss/core": {
          version: "0.1.0",
          resolved: "file:../core",
        },
      },
      ["@agboss/core"],
    );
    const result = await supplyChainOf({
      root: dir,
      allowed: [],
      registry: undefined,
      ports: recordedRegistry(),
    });
    expect(result.problems.map((one) => one.code)).toEqual([
      "supply-chain.unverified-local-package",
    ]);
    expect(Object.keys(result.provenance.packages)).toEqual(["@agboss/core"]);
  });
});

describe("what is said of a package nothing excuses", () => {
  const dir = (): string => project({ "node_modules/@agboss/core": entryOf("@agboss/core") });

  it("says what is missing and nothing of an exception that never was", async () => {
    for (const allowed of [[], [{ packageName: "@agboss/redis", reason: "r" }]]) {
      const result = await supplyChainOf({
        root: dir(),
        allowed,
        registry: undefined,
        ports: absent(),
      });
      expect(result.problems).toEqual([
        {
          code: "supply-chain.provenance-missing",
          message: "@agboss/core@0.1.1: npm holds no attestation for it",
        },
      ]);
    }
  });

  it("says its exception has expired, and only then", async () => {
    const result = await supplyChainOf({
      root: dir(),
      allowed: [
        { packageName: "@agboss/core", reason: "r", expiresAt: "2026-01-01T00:00:00Z" },
        { packageName: "@agboss/core", reason: "r2", expiresAt: "2026-02-01T00:00:00Z" },
      ],
      registry: undefined,
      ports: absent(),
    });
    expect(result.problems.map((one) => one.message)).toEqual([
      "@agboss/core@0.1.1: npm holds no attestation for it (its signed override has expired)",
    ]);
  });

  it("a live exception among expired ones is the one in force", async () => {
    const result = await supplyChainOf({
      root: dir(),
      allowed: [
        { packageName: "@agboss/core", reason: "old", expiresAt: "2026-01-01T00:00:00Z" },
        { packageName: "@agboss/core", reason: "now", expiresAt: "2027-01-01T00:00:00Z" },
      ],
      registry: undefined,
      ports: absent(),
    });
    expect(result.problems).toEqual([]);
    expect(result.provenance.packages["@agboss/core"]?.overrideReason).toBe("now");
  });

  it("an exception does not excuse a mismatch: tamper evidence is never overridable", async () => {
    const tampered = project({
      "node_modules/@agboss/core": entryOf("@agboss/core", {
        integrity: recorded.packages["@agboss/cli"]?.integrity,
      }),
    });
    const result = await supplyChainOf({
      root: tampered,
      allowed: [{ packageName: "@agboss/core", reason: "r" }],
      registry: undefined,
      ports: recordedRegistry(),
    });
    expect(result.problems.map((one) => one.code)).toEqual(["supply-chain.provenance-mismatch"]);
  });
});
