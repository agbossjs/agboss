/**
 * #1485 (ADR-0042) — what start does with `packageProvenance`: offline, it compares the `@agboss/*` packages it
 * runs with the ones the gate verified and sealed. A package of another version, or one that is sealed as a
 * dependency of the build and is not installed, is no attested build; a development-only package (the CLI,
 * pruned by `npm ci --omit=dev`) may be absent. The sealed commit hashes and statuses reach the start log and the
 * health report. No test reaches the network, and none needs a key but the attester's.
 */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { logBuild } from "../../src/application/instance-build.js";
import { HealthComponentKind, HealthStatus } from "../../src/health/health-check.js";
import { BuildCode, BuildNotAttestedError } from "../../src/manifest/build-error.js";
import { BuildStatus } from "../../src/manifest/build-status.js";
import type { BuildManifest, PackageProvenance } from "../../src/manifest/manifest-types.js";
import {
  installedVersionOf,
  packageProvenanceProblemsOf,
  provenanceSummaryOf,
} from "../../src/manifest/package-provenance.js";
import { checkBuildAtStart } from "../../src/manifest/start-check.js";
import { frameworkPackageJson } from "../../src/package-json.js";
import { MANIFEST_FILE } from "../../src/manifest/manifest-types.js";
import { asFixture } from "../helpers/as-fixture.js";
import { assembledHelp, builtDirectory, HelpApplication } from "./fixture.js";

type Entry = PackageProvenance["packages"][string];

const CORE_VERSION = (frameworkPackageJson() as { version: string }).version;

const entry = (over: Partial<Entry> = {}): Entry => ({
  version: "0.1.1",
  integrity: `sha512-${"A".repeat(86)}==`,
  developmentOnly: false,
  status: "verified",
  repository: "https://github.com/agbossjs/postgres",
  workflow: ".github/workflows/release.yml",
  commitHash: "a".repeat(40),
  transparencyLogEntry: "4226351663",
  verifiedAt: "2026-12-04T12:00:00.000Z",
  ...over,
});

const manifestWith = (packages: Record<string, unknown> | null): BuildManifest =>
  asFixture<BuildManifest>({ packageProvenance: packages === null ? null : { packages } });

/** A project with these packages installed at these versions, and the folder of a build in it. */
function installed(versions: Record<string, string | null>): string {
  const root = mkdtempSync(path.join(tmpdir(), "agboss-installed-"));
  for (const [name, version] of Object.entries(versions)) {
    const dir = path.join(root, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "package.json"),
      version === null ? "{ not json" : JSON.stringify({ name, version }),
    );
  }
  const build = path.join(root, "dist");
  mkdirSync(build);
  return build;
}

const problems = (
  manifest: BuildManifest,
  directory: string,
  core: string | undefined = CORE_VERSION,
) => packageProvenanceProblemsOf(manifest, directory, core).map((one) => one.message);

describe("the installed packages against the sealed ones", () => {
  it.each(["@agboss/mysql", "@agboss/github", "@agboss/telegram", "@agboss/slack"])(
    "%s, a 0.1.3 car (#1520), is read offline like any sealed package: matched, another version, or missing",
    (name) => {
      const sealed = manifestWith({ [name]: entry({ version: "0.1.3" }) });
      expect(problems(sealed, installed({ [name]: "0.1.3" }))).toEqual([]);
      expect(problems(sealed, installed({ [name]: "0.1.2" }))).toEqual([
        `${name} is 0.1.2, the build was attested with 0.1.3`,
      ]);
      expect(problems(sealed, installed({}))).toEqual([
        `${name} is sealed as a dependency of the build and is not installed`,
      ]);
    },
  );

  it("@agboss/opensearch, the 0.1.4 car (#701), is read offline like any sealed package", () => {
    const name = "@agboss/opensearch";
    const sealed = manifestWith({ [name]: entry({ version: "0.1.4" }) });
    expect(problems(sealed, installed({ [name]: "0.1.4" }))).toEqual([]);
    expect(problems(sealed, installed({ [name]: "0.1.3" }))).toEqual([
      `${name} is 0.1.3, the build was attested with 0.1.4`,
    ]);
    expect(problems(sealed, installed({}))).toEqual([
      `${name} is sealed as a dependency of the build and is not installed`,
    ]);
  });

  it("a manifest that seals none holds nothing to account for", () => {
    expect(problems(manifestWith(null), installed({}))).toEqual([]);
    expect(
      packageProvenanceProblemsOf(asFixture<BuildManifest>({}), installed({}), "0.1.1"),
    ).toEqual([]);
  });

  it("every sealed package installed at its sealed version: no problem", () => {
    const dir = installed({ "@agboss/postgres": "0.1.1" });
    expect(
      problems(
        manifestWith({
          "@agboss/core": entry({ version: CORE_VERSION }),
          "@agboss/postgres": entry(),
        }),
        dir,
      ),
    ).toEqual([]);
  });

  it("a package of another version, even a newer one, is refused, naming both versions", () => {
    const dir = installed({ "@agboss/postgres": "0.1.2" });
    expect(problems(manifestWith({ "@agboss/postgres": entry() }), dir)).toEqual([
      "@agboss/postgres is 0.1.2, the build was attested with 0.1.1",
    ]);
  });

  it("the running core of another version than the sealed one is refused", () => {
    expect(
      problems(
        manifestWith({ "@agboss/core": entry({ version: "0.1.1" }) }),
        installed({}),
        "0.1.2",
      ),
    ).toEqual(["@agboss/core is 0.1.2, the build was attested with 0.1.1"]);
  });

  it("a package sealed as a dependency of the build and not installed is refused", () => {
    expect(problems(manifestWith({ "@agboss/postgres": entry() }), installed({}))).toEqual([
      "@agboss/postgres is sealed as a dependency of the build and is not installed",
    ]);
    expect(
      packageProvenanceProblemsOf(
        manifestWith({ "@agboss/core": entry() }),
        installed({}),
        undefined,
      ).map((one) => one.message),
    ).toEqual(["@agboss/core is sealed as a dependency of the build and is not installed"]);
  });

  it("a development-only package may be absent, as after npm ci --omit=dev; present, its version must still match", () => {
    const sealed = manifestWith({ "@agboss/cli": entry({ developmentOnly: true }) });
    expect(problems(sealed, installed({}))).toEqual([]);
    expect(problems(sealed, installed({ "@agboss/cli": "0.1.1" }))).toEqual([]);
    expect(problems(sealed, installed({ "@agboss/cli": "0.0.9" }))).toEqual([
      "@agboss/cli is 0.0.9, the build was attested with 0.1.1",
    ]);
  });

  it("a package.json that is not readable is a package that is not there", () => {
    expect(
      problems(
        manifestWith({ "@agboss/postgres": entry() }),
        installed({ "@agboss/postgres": null }),
      ),
    ).toEqual(["@agboss/postgres is sealed as a dependency of the build and is not installed"]);
  });

  it("an overridden package is held to its version like any other", () => {
    const dir = installed({ "@agboss/redis": "0.2.0" });
    expect(
      problems(
        manifestWith({
          "@agboss/redis": entry({ status: "overridden", overrideReason: "mirror" }),
        }),
        dir,
      ),
    ).toEqual(["@agboss/redis is 0.2.0, the build was attested with 0.1.1"]);
  });

  it("every problem carries the code of the check", () => {
    const [one] = packageProvenanceProblemsOf(
      manifestWith({ "@agboss/postgres": entry() }),
      installed({}),
      "0.1.1",
    );
    expect(one?.code).toBe(BuildCode.PackageProvenance);
  });
});

describe("a sealed table that is not one the gate writes", () => {
  const dir = installed({});

  it.each([
    ["is no table", { packages: "x" }, "packageProvenance is not a table of packages"],
    ["is no object", "x", "packageProvenance is not a table of packages"],
    ["is a list", [], "packageProvenance is not a table of packages"],
    ["is null packages", { packages: null }, "packageProvenance is not a table of packages"],
    ["is a list of packages", { packages: [] }, "packageProvenance is not a table of packages"],
  ])("a seal that %s", (_why, sealed, message) => {
    expect(problems(asFixture<BuildManifest>({ packageProvenance: sealed }), dir)).toEqual([
      message,
    ]);
  });

  it.each([
    [
      "a name outside the scope",
      "evil-package",
      'packageProvenance names "evil-package", which is no @agboss/* package',
    ],
    [
      "a path in the name",
      "@agboss/../../etc",
      'packageProvenance names "@agboss/../../etc", which is no @agboss/* package',
    ],
    [
      "a scope that is only the end of a name",
      "x@agboss/core",
      'packageProvenance names "x@agboss/core", which is no @agboss/* package',
    ],
    [
      "a long name is cut",
      `@agboss/${"x".repeat(100)}!`,
      `packageProvenance names "${`@agboss/${"x".repeat(100)}!`.slice(0, 60)}", which is no @agboss/* package`,
    ],
  ])("%s", (_why, name, message) => {
    expect(problems(manifestWith({ [name]: entry() }), dir)).toEqual([message]);
  });

  it("a name of the scope is lowercase letters and digits, then dots, dashes and underscores", () => {
    for (const name of ["@agboss/a", "@agboss/0x", "@agboss/a.b_c-d"])
      expect(problems(manifestWith({ [name]: entry({ developmentOnly: true }) }), dir)).toEqual([]);
    for (const name of [
      "@agboss/",
      "@agboss/-a",
      "@agboss/.a",
      "@agboss/_a",
      "@agboss/A",
      "@agboss/a b",
      "@agboss/a/b",
      "@agboss/a!",
      "@agboss/aA",
      "@other/core",
    ])
      expect(problems(manifestWith({ [name]: entry() }), dir)).toEqual([
        `packageProvenance names "${name}", which is no @agboss/* package`,
      ]);
  });

  it.each([
    ["an entry that is no object", "x", "packageProvenance of @agboss/redis is not an entry"],
    ["an array", [], "packageProvenance of @agboss/redis is not an entry"],
    ["null", null, "packageProvenance of @agboss/redis is not an entry"],
    [
      "a version missing",
      entry({ version: asFixture<string>(undefined) }),
      "packageProvenance of @agboss/redis lacks version",
    ],
    [
      "an empty commit",
      entry({ commitHash: "" }),
      "packageProvenance of @agboss/redis lacks commitHash",
    ],
    [
      "two fields missing",
      entry({ integrity: asFixture<string>({}), workflow: asFixture<string>(undefined) }),
      "packageProvenance of @agboss/redis lacks integrity, workflow",
    ],
    [
      "developmentOnly missing",
      entry({ developmentOnly: asFixture<boolean>({}) }),
      "packageProvenance of @agboss/redis lacks developmentOnly",
    ],
    [
      "a status of no kind",
      entry({ status: asFixture<"verified">({}) }),
      "packageProvenance of @agboss/redis has a status of no kind",
    ],
    [
      "an override with no reason",
      entry({ status: "overridden" }),
      "packageProvenance of @agboss/redis is overridden with no reason",
    ],
  ])("%s", (_why, sealed, message) => {
    expect(problems(manifestWith({ "@agboss/redis": sealed }), dir)).toEqual([message]);
  });
});

describe("where a package is found", () => {
  it("up the tree from the build's folder, as Node resolves it, through a link", () => {
    const root = mkdtempSync(path.join(tmpdir(), "agboss-found-"));
    const real = path.join(root, "store", "redis");
    mkdirSync(real, { recursive: true });
    writeFileSync(path.join(real, "package.json"), JSON.stringify({ version: "0.1.9" }));
    mkdirSync(path.join(root, "node_modules", "@agboss"), { recursive: true });
    symlinkSync(real, path.join(root, "node_modules", "@agboss", "redis"));
    const deep = path.join(root, "apps", "desk", "dist");
    mkdirSync(deep, { recursive: true });
    expect(installedVersionOf("@agboss/redis", deep)).toBe("0.1.9");
    expect(installedVersionOf("@agboss/postgres", deep)).toBeUndefined();
  });

  it("the nearest copy wins over one further up", () => {
    const root = mkdtempSync(path.join(tmpdir(), "agboss-near-"));
    for (const [folder, version] of [
      ["", "0.1.0"],
      ["apps/desk", "0.2.0"],
    ] as const) {
      const dir = path.join(root, folder, "node_modules", "@agboss", "redis");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
    }
    expect(installedVersionOf("@agboss/redis", path.join(root, "apps", "desk", "dist"))).toBe(
      "0.2.0",
    );
  });

  it("a package.json with no version states none", () => {
    const root = mkdtempSync(path.join(tmpdir(), "agboss-nover-"));
    const dir = path.join(root, "node_modules", "@agboss", "redis");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x" }));
    expect(installedVersionOf("@agboss/redis", root)).toBeUndefined();
    writeFileSync(path.join(dir, "package.json"), "[1]");
    expect(installedVersionOf("@agboss/redis", root)).toBeUndefined();
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: 5 }));
    expect(installedVersionOf("@agboss/redis", root)).toBeUndefined();
    writeFileSync(path.join(dir, "package.json"), "null");
    expect(installedVersionOf("@agboss/redis", root)).toBeUndefined();
  });
});

describe("what start, the log and the health report say", () => {
  const sealed = (over: Record<string, Entry> = {}): PackageProvenance => ({
    packages: {
      "@agboss/core": entry({
        version: CORE_VERSION,
        repository: "https://github.com/agbossjs/agboss",
      }),
      ...over,
    },
  });
  const env = (built: Awaited<ReturnType<typeof builtDirectory>>): NodeJS.ProcessEnv => ({
    ...built.pin,
    AGBOSS_MANIFEST_PATH: path.join(built.directory, MANIFEST_FILE),
  });
  const entryFile = (built: Awaited<ReturnType<typeof builtDirectory>>) =>
    path.join(built.directory, "dist", "main.js");

  it("AC2: an attested start with its packages in place carries each one's version, status and commit", async () => {
    const built = await builtDirectory(await assembledHelp(), {
      provenance: sealed({ "@agboss/cli": entry({ developmentOnly: true }) }),
    });
    const started = await checkBuildAtStart({
      assembled: await assembledHelp(),
      env: env(built),
      entry: entryFile(built),
    });
    expect(started.status).toBe(BuildStatus.Attested);
    expect(
      started.packages?.map((one) => [one.name, one.version, one.status, one.commitHash]),
    ).toEqual([
      ["@agboss/cli", "0.1.1", "verified", "a".repeat(40)],
      ["@agboss/core", CORE_VERSION, "verified", "a".repeat(40)],
    ]);
  });

  it("an attested build with no sealed provenance says nothing of packages", async () => {
    const built = await builtDirectory(await assembledHelp());
    const started = await checkBuildAtStart({
      assembled: await assembledHelp(),
      env: env(built),
      entry: entryFile(built),
    });
    expect(started).not.toHaveProperty("packages");
  });

  it("AC2: a start refuses an installed package that differs, fail closed, naming it", async () => {
    const built = await builtDirectory(await assembledHelp(), {
      provenance: sealed({ "@agboss/redis": entry() }),
    });
    await expect(
      checkBuildAtStart({
        assembled: await assembledHelp(),
        env: env(built),
        entry: entryFile(built),
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof BuildNotAttestedError &&
        error.problems.some(
          (one) =>
            one.code === BuildCode.PackageProvenance && one.message.includes("@agboss/redis"),
        ),
    );
  });

  it("the signed manifest cannot be edited into one that hides a package: the attestation covers packageProvenance", async () => {
    const built = await builtDirectory(await assembledHelp(), {
      provenance: sealed({ "@agboss/redis": entry({ developmentOnly: true }) }),
    });
    const tampered = { ...built.manifest, packageProvenance: sealed() };
    writeFileSync(path.join(built.directory, MANIFEST_FILE), JSON.stringify(tampered));
    await expect(
      checkBuildAtStart({
        assembled: await assembledHelp(),
        env: env(built),
        entry: entryFile(built),
      }),
    ).rejects.toThrow(BuildNotAttestedError);
  });

  it("the start log names each verified package's commit; an override is a warning with its reason", () => {
    const sink = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    logBuild(sink, {
      status: BuildStatus.Attested,
      buildId: "abc",
      packages: provenanceSummaryOf({
        packages: {
          "@agboss/redis": entry({
            status: "overridden",
            overrideReason: "mirror strips bundles",
            commitHash: "none",
          }),
          "@agboss/core": entry({ commitHash: "f".repeat(40) }),
        },
      }),
    });
    expect(sink.info.mock.calls).toEqual([
      ["build.attested", "build abc is attested"],
      [
        "supply-chain.provenance-verified",
        `@agboss/core@0.1.1 was built from commit ${"f".repeat(40)}`,
      ],
    ]);
    expect(sink.warn.mock.calls).toEqual([
      [
        "supply-chain.provenance-overridden",
        "@agboss/redis@0.1.1 runs on a signed override: mirror strips bundles",
      ],
    ]);
  });

  it("an override with no reason in its summary is logged with none", () => {
    const sink = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    logBuild(sink, {
      status: BuildStatus.Attested,
      buildId: "abc",
      packages: [
        { name: "@agboss/redis", version: "0.1.1", status: "overridden", commitHash: "none" },
      ],
    });
    expect(sink.warn.mock.calls).toEqual([
      ["supply-chain.provenance-overridden", "@agboss/redis@0.1.1 runs on a signed override: "],
    ]);
  });

  it("the summary is sorted by name, empty for none", () => {
    expect(provenanceSummaryOf(null)).toEqual([]);
    expect(provenanceSummaryOf({ packages: {} })).toEqual([]);
    expect(
      provenanceSummaryOf({
        packages: { "@agboss/redis": entry(), "@agboss/cli": entry(), "@agboss/core": entry() },
      }).map((one) => one.name),
    ).toEqual(["@agboss/cli", "@agboss/core", "@agboss/redis"]);
    expect(provenanceSummaryOf({ packages: { "@agboss/cli": entry() } })[0]).not.toHaveProperty(
      "overrideReason",
    );
  });

  it("AC2: the health report lists each package with its commit; an override makes it degraded with the reason", async () => {
    const built = await builtDirectory(await assembledHelp(), {
      provenance: sealed({
        "@agboss/cli": entry({
          developmentOnly: true,
          status: "overridden",
          overrideReason: "mirror strips bundles",
          commitHash: "none",
        }),
      }),
    });
    const { app } = await builtApplicationOf(
      HelpApplication,
      { handleSignals: false, processEnv: env(built) },
      { registersBuild: true, entry: entryFile(built) },
    );
    try {
      const components = (await app.checkLiveness()).components.filter(
        (one) => one.kind === HealthComponentKind.PackageProvenance,
      );
      expect(components.map((one) => [one.name, one.status])).toEqual([
        ["@agboss/cli@0.1.1 none", HealthStatus.Degraded],
        [`@agboss/core@${CORE_VERSION} ${"a".repeat(40)}`, HealthStatus.Healthy],
      ]);
      expect(components[0]?.reason).toBe(
        "[supply-chain.provenance-overridden] mirror strips bundles",
      );
      expect(components[1]).not.toHaveProperty("reason");
    } finally {
      await app.close();
    }
  });
});
