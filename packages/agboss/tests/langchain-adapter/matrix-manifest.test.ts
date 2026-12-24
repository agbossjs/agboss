/**
 * #1553 AC2, AC3 — `langchain-matrix.json`, the supported LangGraph / LangChain versions: the core's
 * ranges are `^<floor>`, the lockfile resolves `<ceiling>`, the CLI pins its Studio, the docs' tables
 * are the matrix's; the band installer verifies what is installed, and the weekly bump moves the
 * ceiling — never the floor — to the newest stable release old enough to install.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runNode } from "../helpers/process.js";

const repo = new URL("../../../../", import.meta.url).pathname;

type Band = Readonly<Record<string, string>>;
interface Matrix {
  readonly floor: Band;
  readonly ceiling: Band;
  readonly studio: Band;
}
interface MatrixModule {
  readonly MATRIX_DOCS: readonly string[];
  readonly matrixOf: (root: string) => Matrix;
  readonly matrixProblems: (root: string) => readonly string[];
  readonly compareVersions: (a: string, b: string) => number;
  readonly latestInMajor: (current: string, versions: readonly string[]) => string;
  readonly matrixTable: (matrix: Matrix) => string;
}
interface BandModule {
  readonly bandProblems: (root: string, band: string) => readonly string[];
}
interface BumpModule {
  readonly nextCeiling: (
    ceiling: Band,
    times: Readonly<Record<string, Readonly<Record<string, string>>>>,
    before: string,
  ) => Band;
}
const lib = (await import(join(repo, "scripts/langchain-matrix.mjs"))) as MatrixModule;
const { bandProblems } = (await import(
  join(repo, "scripts/install-langchain-band.mjs")
)) as BandModule;
const { nextCeiling } = (await import(
  join(repo, "scripts/bump-langchain-ceiling.mjs")
)) as BumpModule;

const matrix = lib.matrixOf(repo);
const PACKAGES = [
  "@langchain/core",
  "@langchain/langgraph",
  "@langchain/langgraph-checkpoint",
  "@langchain/openai",
];

let root = "";
afterEach(() => {
  if (root !== "") rmSync(root, { recursive: true, force: true });
  root = "";
});

/** A copy of what the matrix is checked against. */
function copyOfRepo(): string {
  root = mkdtempSync(join(tmpdir(), "agboss-matrix-"));
  const files = [
    "langchain-matrix.json",
    "package-lock.json",
    "packages/agboss/package.json",
    "packages/agboss-cli/package.json",
    ...lib.MATRIX_DOCS,
  ];
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(repo, file), join(root, file));
  }
  return root;
}

const edit = (file: string, change: (text: string) => string): void => {
  writeFileSync(join(root, file), change(readFileSync(join(root, file), "utf8")));
};

describe("#1553 AC2: the matrix and what must agree with it", () => {
  it("syncs langchain-matrix.json with package.json, lockfile & README", () => {
    expect(lib.matrixProblems(repo)).toEqual([]);
  });

  it("declares the floor of the spec and a ceiling at or above it, for the same four packages", () => {
    expect(matrix.floor).toEqual({
      "@langchain/core": "1.2.12",
      "@langchain/langgraph": "1.4.17",
      "@langchain/langgraph-checkpoint": "1.2.0",
      "@langchain/openai": "1.5.13",
    });
    expect(Object.keys(matrix.ceiling)).toEqual(PACKAGES);
    for (const name of PACKAGES) {
      expect(
        lib.compareVersions(matrix.floor[name] ?? "", matrix.ceiling[name] ?? ""),
      ).toBeLessThanOrEqual(0);
    }
    expect(
      lib.compareVersions(matrix.ceiling["@langchain/core"] ?? "", "1.5.4"),
    ).toBeGreaterThanOrEqual(0);
    expect(
      lib.compareVersions(matrix.ceiling["@langchain/langgraph"] ?? "", "1.7.9"),
    ).toBeGreaterThanOrEqual(0);
    expect(
      lib.compareVersions(matrix.ceiling["@langchain/langgraph-checkpoint"] ?? "", "1.2.3"),
    ).toBeGreaterThanOrEqual(0);
    expect(matrix.studio).toEqual({ "@langchain/langgraph-api": "1.5.5" });
  });

  it("the checkpoint package is a direct dependency of the core, not only LangGraph's", () => {
    const pkg = JSON.parse(readFileSync(join(repo, "packages/agboss/package.json"), "utf8")) as {
      dependencies: Readonly<Record<string, string>>;
    };

    expect(pkg.dependencies["@langchain/langgraph-checkpoint"]).toBe("^1.2.0");
  });

  it.each([
    [
      "a range that drifts from ^<floor>",
      "packages/agboss/package.json",
      (t: string) => t.replace('"@langchain/core": "^1.2.12"', '"@langchain/core": "^1.3.0"'),
      "packages/agboss/package.json: @langchain/core is ^1.3.0, not ^1.2.12",
    ],
    [
      "a lockfile that drifts from the ceiling",
      "package-lock.json",
      (t: string) =>
        t.replace(/("node_modules\/@langchain\/core": \{\s*"version": ")[^"]+/, "$11.5.3"),
      "package-lock.json: @langchain/core resolves 1.5.3",
    ],
    [
      "a floor above its ceiling",
      "langchain-matrix.json",
      (t: string) => t.replace('"@langchain/openai": "1.5.13"', '"@langchain/openai": "9.0.0"'),
      "@langchain/openai: floor 9.0.0 above ceiling",
    ],
    [
      "a README table that drifts",
      "README.md",
      (t: string) => t.replace(/\| 1\.2\.12 /, "| 1.2.11 "),
      "README.md: the supported-versions table is not the matrix's",
    ],
    [
      "a wiki page without the markers",
      "wiki/Architecture.md",
      (t: string) => t.replace("<!-- langchain-matrix:start -->", ""),
      "wiki/Architecture.md: no <!-- langchain-matrix:start -->",
    ],
    [
      "a Studio pin that drifts",
      "packages/agboss-cli/package.json",
      (t: string) =>
        t.replace('"@langchain/langgraph-api": "1.5.5"', '"@langchain/langgraph-api": "^1.5.5"'),
      "@langchain/langgraph-api is ^1.5.5, not 1.5.5",
    ],
  ])("fails on %s", (_case, file, change, problem) => {
    copyOfRepo();
    edit(file, change);

    expect(lib.matrixProblems(root)).toEqual(
      expect.arrayContaining([expect.stringContaining(problem)]),
    );
  });

  it("orders versions numerically and takes the newest stable one of the same major", () => {
    expect(lib.compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(lib.compareVersions("1.2.3", "1.2.3")).toBe(0);
    expect(() => lib.compareVersions("1.2.3-rc.1", "1.2.3")).toThrow("not a stable version");
    expect(lib.latestInMajor("1.5.4", ["1.5.3", "1.6.0-rc.0", "1.9.0", "2.0.0", "1.10.1"])).toBe(
      "1.10.1",
    );
    expect(lib.latestInMajor("1.5.4", ["1.5.3", "2.0.0"])).toBe("1.5.4");
  });
});

describe("#1553 AC3: the band installer's verification", () => {
  /** A root whose node_modules hold the given versions of the band's packages. */
  function installed(versions: Band, nested: Readonly<Record<string, string>> = {}): string {
    copyOfRepo();
    const place = (dir: string, name: string, version: string): void => {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, "package.json"), JSON.stringify({ name, version }));
    };
    for (const [name, version] of Object.entries(versions))
      place(join(root, "node_modules"), name, version);
    for (const [path, version] of Object.entries(nested)) {
      const [owner, name] = path.split(">") as [string, string];
      place(join(root, "node_modules", owner, "node_modules"), name, version);
    }
    return root;
  }

  it("verifies the ceiling npm ci installed, and the floor once it is in place", () => {
    expect(bandProblems(installed(matrix.ceiling), "ceiling")).toEqual([]);
    expect(bandProblems(installed(matrix.floor), "floor")).toEqual([]);
  });

  it("refuses another version than the band's, a missing package and an unknown band", () => {
    const ceilingInstalled = installed(matrix.ceiling);

    expect(bandProblems(ceilingInstalled, "floor")).toEqual(
      PACKAGES.map((name): unknown =>
        expect.stringContaining(
          `${name}: @agboss/core resolves ${String(matrix.ceiling[name])}, the floor is`,
        ),
      ),
    );
    rmSync(join(root, "node_modules/@langchain/openai"), { recursive: true });
    expect(bandProblems(root, "ceiling")).toEqual([
      expect.stringContaining("@langchain/openai: @agboss/core resolves nothing"),
    ]);
    expect(bandProblems(root, "middle")).toEqual(['no band "middle" in langchain-matrix.json']);
  });

  it("refuses a band package that resolves its own checkpoint package or core: two copies are two BaseCheckpointSaver classes", () => {
    const withCopy = installed(matrix.ceiling, {
      "@langchain/langgraph>@langchain/langgraph-checkpoint": "1.2.0",
    });

    expect(bandProblems(withCopy, "ceiling")).toEqual([
      expect.stringContaining(
        "@langchain/langgraph: resolves another @langchain/langgraph-checkpoint (1.2.0 at node_modules/@langchain/langgraph/node_modules/@langchain/langgraph-checkpoint)",
      ),
    ]);
  });

  it("reads the floor where npm puts it beside the core: packages/agboss/node_modules wins over the root's", () => {
    installed(matrix.ceiling);
    for (const [name, version] of Object.entries(matrix.floor)) {
      mkdirSync(join(root, "packages/agboss/node_modules", name), { recursive: true });
      writeFileSync(
        join(root, "packages/agboss/node_modules", name, "package.json"),
        JSON.stringify({ name, version }),
      );
    }

    expect(bandProblems(root, "floor")).toEqual([]);
    expect(bandProblems(root, "ceiling")).toHaveLength(PACKAGES.length);
  });

  it("the CLI refuses a band that is not floor or ceiling, and prints the verified versions", async () => {
    const script = join(repo, "scripts/install-langchain-band.mjs");
    installed(matrix.ceiling);

    const usage = await runNode([script, "--band", "middle", "--root", root]);
    const ok = await runNode([script, "--band", "ceiling", "--verify-only", "--root", root]);
    const floor = await runNode([script, "--band", "floor", "--verify-only", "--root", root]);

    expect(usage.status).toBe(2);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("the ceiling band is installed and verified");
    expect(floor.status).toBe(1);
    expect(floor.stderr).toContain("the floor band is not installed");
  });
});

describe("#1553 AC3: the weekly ceiling bump", () => {
  const before = "2026-12-10T00:00:00.000Z";
  const times = {
    "@langchain/core": {
      "1.5.4": "2026-12-01T00:00:00Z",
      "1.6.0": "2026-12-05T00:00:00Z",
      "1.6.1": "2026-12-12T00:00:00Z",
    },
    "@langchain/langgraph": {
      "1.8.0": "2026-12-01T00:00:00Z",
      "2.0.0": "2026-12-02T00:00:00Z",
      "1.9.0-rc.1": "2026-12-03T00:00:00Z",
    },
    "@langchain/langgraph-checkpoint": { "1.2.3": "2026-12-01T00:00:00Z" },
    "@langchain/openai": { "1.8.8": "2026-12-01T00:00:00Z", "1.8.9": "2026-12-09T00:00:00Z" },
  };

  it("takes the newest stable release in each major old enough to install (#523), never a newer major", () => {
    // versions of its own, never the matrix's: the bump moves those and then runs this test on them
    const ceiling = {
      "@langchain/core": "1.5.4",
      "@langchain/langgraph": "1.8.0",
      "@langchain/langgraph-checkpoint": "1.2.3",
      "@langchain/openai": "1.8.8",
    };

    expect(nextCeiling(ceiling, times, before)).toEqual({
      "@langchain/core": "1.6.0",
      "@langchain/langgraph": "1.8.0",
      "@langchain/langgraph-checkpoint": "1.2.3",
      "@langchain/openai": "1.8.9",
    });
  });

  it("bump-langchain-ceiling.mjs --dry-run against stubbed registry JSON updates ceiling + README table without touching floor", async () => {
    copyOfRepo();
    const registry = join(root, "registry.json");
    const stub = Object.fromEntries(
      PACKAGES.map((name) => [
        name,
        { [matrix.ceiling[name] ?? ""]: "2026-01-01T00:00:00Z", "1.99.0": "2026-01-02T00:00:00Z" },
      ]),
    );
    writeFileSync(registry, JSON.stringify(stub));
    const lock = readFileSync(join(root, "package-lock.json"), "utf8");

    const run = await runNode(
      [
        join(repo, "scripts/bump-langchain-ceiling.mjs"),
        "--root",
        root,
        "--registry",
        registry,
        "--dry-run",
      ],
      { env: { ...process.env, AGBOSS_NPM_BEFORE: "2026-06-01T00:00:00Z" } },
    );
    const bumped = lib.matrixOf(root);

    expect(run.stderr).toBe("");
    expect(run.stdout).toContain("changed=true");
    expect(bumped.floor).toEqual(matrix.floor);
    expect(bumped.studio).toEqual(matrix.studio);
    expect(bumped.ceiling).toEqual(Object.fromEntries(PACKAGES.map((name) => [name, "1.99.0"])));
    for (const doc of lib.MATRIX_DOCS) {
      expect(readFileSync(join(root, doc), "utf8")).toContain(lib.matrixTable(bumped));
    }
    expect(readFileSync(join(root, "package-lock.json"), "utf8")).toBe(lock);
  });

  it("changes nothing when the ceiling is the newest", async () => {
    copyOfRepo();
    const registry = join(root, "registry.json");
    writeFileSync(
      registry,
      JSON.stringify(
        Object.fromEntries(
          PACKAGES.map((name) => [name, { [matrix.ceiling[name] ?? ""]: "2026-01-01T00:00:00Z" }]),
        ),
      ),
    );

    const run = await runNode([
      join(repo, "scripts/bump-langchain-ceiling.mjs"),
      "--root",
      root,
      "--registry",
      registry,
      "--dry-run",
    ]);

    expect(run.stdout).toContain("changed=false");
    expect(lib.matrixProblems(root)).toEqual([]);
  });
});
