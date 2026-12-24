/**
 * #1485 — `agboss gate run protected|release` verifies the Sigstore provenance of every `@agboss/*` package of the
 * lockfile before a test, an eval or a build runs, and seals what it found into the manifest. Offline: the
 * registry's answers and the trusted root are the recorded ones of the real 0.1.1 releases, handed to the CLI.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferredStagesOf } from "../../src/cli/gate-run-data.js";
import {
  installRecorded,
  ports,
  recorded,
  recordedRegistry,
  writeRecordedLockfile,
} from "../supply-chain/recorded.js";
import { agboss, DESK_ALIASES_ALLOWED, envelope, fixture, type AgbossCall } from "./agboss.js";
import { writeProjectTsconfig } from "./project-tsconfig.js";

const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
const DESK = fixture("test-workflow/test.workflow.ts");

const POLICY = `signing:
  mode: ssh-key
build:
  command: "true"
  outputDirectory: dist
tests:
  command: "touch tests-ran.marker"
gates:
  pull-request: {}
  protected: { attest: [] }
  release: { attest: [] }
${DESK_ALIASES_ALLOWED}`;

interface Project {
  readonly dir: string;
  readonly ci: string;
}

/** A project with a built `dist/`, a registry of one approver and one attester, and the recorded core in its lockfile. */
function project(policy = POLICY): Project {
  const dir = mkdtempSync(join(tmpdir(), "agboss-supply-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "desk", agboss: {} }));
  writeProjectTsconfig(dir);
  installRecorded(dir, "@agboss/core");
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "main.js"), "export const main = 1;\n");
  writeFileSync(join(dir, "gates.yaml"), policy);
  writeRecordedLockfile(dir);
  const key = (name: string): string => {
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", join(dir, name)], {
      stdio: "pipe",
    });
    return join(dir, name);
  };
  key("alice");
  const ci = key("ci");
  return { dir, ci };
}

async function signers(p: Project): Promise<void> {
  const alice = join(p.dir, "alice");
  expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], p.dir)).code).toBe(0);
  const added = await agboss(
    [
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${p.ci}.pub`,
      "--id",
      "ci",
      "--role",
      "attester",
    ],
    p.dir,
  );
  expect(added.code, added.stderr).toBe(0);
}

const run = (
  p: Project,
  trigger: string,
  world = recordedRegistry(),
  env: NodeJS.ProcessEnv = {},
) =>
  agboss(
    [
      "gate",
      "run",
      trigger,
      "--application",
      DESK,
      "--project",
      p.dir,
      "--json",
      "--attest-key",
      p.ci,
    ],
    p.dir,
    env,
    false,
    { supplyChain: world },
  );

interface RunResult {
  readonly stages: readonly { stage: string; status: string; exitCode: number }[];
  readonly failedStage?: string;
}
const resultOf = (call: AgbossCall): RunResult => envelope(call).result as RunResult;

interface Sealed {
  packageProvenance: { packages: Record<string, Record<string, unknown>> } | null;
  attestation?: unknown;
}
const manifestOf = (p: Project): Sealed =>
  JSON.parse(readFileSync(join(p.dir, "dist", "agboss.manifest.json"), "utf8")) as Sealed;

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!hasOpenSsh)("the supply-chain stage of gate run", () => {
  it("AC1: verifies before the tests and the build, seals packageProvenance, and the attester signs it", async () => {
    const p = project();
    await signers(p);
    const call = await run(p, "protected");
    expect(call.code, call.stdout + call.stderr).toBe(0);
    expect(resultOf(call).stages.map((one) => one.stage)).toEqual([
      "supply-chain",
      "language",
      "gate",
      "tests",
      "build",
      "attest",
    ]);
    const sealed = manifestOf(p).packageProvenance;
    expect(sealed?.packages["@agboss/core"]).toMatchObject({
      version: "0.1.1",
      integrity: recorded.packages["@agboss/core"]?.integrity,
      developmentOnly: false,
      status: "verified",
      repository: "https://github.com/agbossjs/agboss",
      workflow: ".github/workflows/release.yml",
      commitHash: "af1db00aa9bcb0b5d2b8046f51ae83ad05c6a3fe",
    });
    expect(manifestOf(p).attestation).toBeDefined();
    expect(existsSync(join(p.dir, "tests-ran.marker"))).toBe(true);
  }, 180_000);

  it("the registry is npm_config_registry when it is an https URL, npm's otherwise", async () => {
    for (const [named, base] of [
      ["https://mirror.example/npm", "https://mirror.example/npm"],
      ["http://mirror.example/npm", "https://registry.npmjs.org"],
      ["mirror", "https://registry.npmjs.org"],
    ] as const) {
      const p = project();
      await signers(p);
      const world = recordedRegistry();
      await run(p, "protected", world, { npm_config_registry: named });
      expect(world.urls[0]?.startsWith(base), named).toBe(true);
    }
  }, 180_000);

  it("explains its codes", async () => {
    for (const code of [
      "supply-chain.provenance-missing",
      "supply-chain.provenance-mismatch",
      "supply-chain.unverified-local-package",
      "supply-chain.provenance-overridden",
    ])
      expect((await agboss(["explain", code, "--json"])).code, code).toBe(0);
  });

  it("release verifies too", async () => {
    const p = project();
    await signers(p);
    const call = await run(p, "release");
    expect(call.code, call.stdout + call.stderr).toBe(0);
    expect(resultOf(call).stages.map((one) => one.stage)).toContain("supply-chain");
  }, 180_000);

  it("a pull request verifies nothing and fetches nothing", async () => {
    const p = project();
    const world = recordedRegistry();
    const call = await run(p, "pull-request", world);
    expect(call.code, call.stdout + call.stderr).toBe(0);
    expect(resultOf(call).stages.map((one) => one.stage)).toEqual(["language", "gate", "tests"]);
    expect(world.urls).toEqual([]);
  }, 180_000);

  describe("fail closed: exit 7 at supply-chain, first of all: nothing of the project is loaded", () => {
    const stoppedAt = (call: AgbossCall, p: Project, code: string) => {
      expect(call.code, call.stdout + call.stderr).toBe(7);
      expect(resultOf(call).failedStage).toBe("supply-chain");
      expect(resultOf(call).stages.map((one) => one.stage)).toEqual(["supply-chain"]);
      expect(call.stderr).toContain(`[${code}]`);
      expect(existsSync(join(p.dir, "tests-ran.marker"))).toBe(false);
      expect(existsSync(join(p.dir, "dist", "agboss.manifest.json"))).toBe(false);
    };

    it("a tampered tarball: the lockfile pins bytes the release did not attest", async () => {
      const p = project();
      // the lockfile is a protected surface: edited after the registry was signed, the gate would stop at gate
      writeRecordedLockfile(p.dir, ["@agboss/core"], {
        "@agboss/core": { integrity: recorded.packages["@agboss/cli"]?.integrity },
      });
      await signers(p);
      stoppedAt(await run(p, "protected"), p, "supply-chain.provenance-mismatch");
    }, 180_000);

    it("no attestation on npm", async () => {
      const p = project();
      await signers(p);
      stoppedAt(
        await run(
          p,
          "protected",
          ports(() => ({ kind: "absent" })),
        ),
        p,
        "supply-chain.provenance-missing",
      );
    }, 180_000);

    it("a replayed bundle of another package", async () => {
      const p = project();
      await signers(p);
      const other = recorded.packages["@agboss/cli"]?.attestations;
      stoppedAt(
        await run(
          p,
          "protected",
          ports(() => ({ kind: "found", body: other })),
        ),
        p,
        "supply-chain.provenance-mismatch",
      );
    }, 180_000);

    it("a workspace or file: package", async () => {
      const p = project();
      writeRecordedLockfile(p.dir, ["@agboss/core"], {
        "@agboss/core": { resolved: "packages/agboss", link: true },
      });
      await signers(p);
      stoppedAt(await run(p, "protected"), p, "supply-chain.unverified-local-package");
    }, 180_000);

    it("a project with no lockfile", async () => {
      const p = project();
      writeFileSync(join(p.dir, "package-lock.json"), "");
      await signers(p);
      expect((await run(p, "protected")).code).toBe(7);
    }, 180_000);

    it("before the application is loaded: a project the language rejects is still stopped at supply-chain first", async () => {
      const p = project();
      await signers(p);
      const call = await agboss(
        [
          "gate",
          "run",
          "protected",
          "--application",
          fixture("cli/broken.workflow.ts"),
          "--project",
          p.dir,
          "--json",
        ],
        p.dir,
        {},
        false,
        { supplyChain: ports(() => ({ kind: "absent" })) },
      );
      expect(call.code).toBe(7);
      expect(resultOf(call).failedStage).toBe("supply-chain");
    }, 180_000);

    it("the same on release", async () => {
      const p = project();
      await signers(p);
      const call = await run(
        p,
        "release",
        ports(() => ({ kind: "absent" })),
      );
      expect(call.code).toBe(7);
      expect(resultOf(call).failedStage).toBe("supply-chain");
    }, 180_000);
  });

  describe("AC3: a signed exception for an air-gapped mirror", () => {
    const withException = (line: string) =>
      `${POLICY}supplyChain:\n  allowUnverifiedPackages:\n    - ${line}\n`;
    const stripped = () => ports(() => ({ kind: "absent" }));

    it("passes, and seals overridden with the reason, and says so", async () => {
      const p = project(
        withException(
          "{ packageName: '@agboss/core', reason: a mirror strips the bundles, expiresAt: '2999-01-01T00:00:00Z' }",
        ),
      );
      await signers(p);
      const call = await run(p, "protected", stripped());
      expect(call.code, call.stdout + call.stderr).toBe(0);
      expect(call.stderr + call.stdout).toContain(
        "[supply-chain.provenance-overridden] @agboss/core@0.1.1 is not verified: a mirror strips the bundles",
      );
      expect(manifestOf(p).packageProvenance?.packages["@agboss/core"]).toMatchObject({
        status: "overridden",
        overrideReason: "a mirror strips the bundles",
        commitHash: "none",
      });
    }, 180_000);

    it("an expired exception is no exception", async () => {
      const p = project(
        withException(
          "{ packageName: '@agboss/core', reason: old, expiresAt: '2020-01-01T00:00:00Z' }",
        ),
      );
      await signers(p);
      const call = await run(p, "protected", stripped());
      expect(call.code).toBe(7);
      expect(call.stderr).toContain("its signed override has expired");
    }, 180_000);

    it("an unsigned edit of gates.yaml that adds the exception is stopped at the gate, before supply-chain excuses anything", async () => {
      const p = project();
      await signers(p);
      writeFileSync(
        join(p.dir, "gates.yaml"),
        withException("{ packageName: '@agboss/core', reason: sneaked in }"),
      );
      const call = await run(p, "protected", stripped());
      expect(call.code, call.stdout + call.stderr).toBe(7);
      expect(resultOf(call).failedStage).toBe("gate");
      expect(call.stderr + call.stdout).not.toContain("provenance-overridden");
      expect(existsSync(join(p.dir, "dist", "agboss.manifest.json"))).toBe(false);
    }, 180_000);

    it("an exception for another package does not cover this one", async () => {
      const p = project(withException("{ packageName: '@agboss/redis', reason: not this one }"));
      await signers(p);
      expect((await run(p, "protected", stripped())).code).toBe(7);
    }, 180_000);

    it("the 0.1.1 name of the line (package) is no longer a line of the file", async () => {
      const p = project(withException("{ package: '@agboss/core', reason: r }"));
      await signers(p);
      const call = await run(p, "protected", stripped());
      expect(call.code).toBe(7);
      expect(envelope(call)).toMatchObject({ error: { code: "gates.invalid" } });
    }, 180_000);

    it("a line that names no @agboss/* package, or no reason, is not a line", async () => {
      for (const line of [
        "{ packageName: left-pad, reason: r }",
        "{ packageName: '@agboss/core', reason: '' }",
        "{ packageName: '@agboss/core', reason: r, expiresAt: tomorrow }",
      ]) {
        const p = project(withException(line));
        const call = await agboss(
          ["gate", "check", "protected", "--application", DESK, "--project", p.dir, "--json"],
          p.dir,
        );
        expect(envelope(call), line).toMatchObject({ error: { code: "gates.invalid" } });
      }
    }, 180_000);
  });
});

describe("AC4: no network outside gate run protected|release", () => {
  const spyFetch = () =>
    vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("the network is not for this command"));

  it("agboss check and agboss gate check, with supplyChain declared, make no call", async () => {
    const policy = `${POLICY}supplyChain:\n  allowUnverifiedPackages:\n    - { packageName: '@agboss/core', reason: r }\n`;
    const p = project(policy);
    const fetched = spyFetch();
    const world = recordedRegistry();
    const root = ["--application", DESK, "--project", p.dir, "--json"];
    for (const trigger of ["pull-request", "protected", "release"]) {
      const call = await agboss(["gate", "check", trigger, ...root], p.dir, {}, false, {
        supplyChain: world,
      });
      expect(call.code, call.stdout + call.stderr).toBe(0);
    }
    const checked = await agboss(["check", "--application", DESK, "--json"], p.dir, {}, false, {
      supplyChain: world,
    });
    expect(checked.code, checked.stdout + checked.stderr).toBe(0);
    expect(fetched).not.toHaveBeenCalled();
    expect(world.urls).toEqual([]);
  }, 180_000);

  it("gate run --pr reads the tree as data: on a protected ref or a release the stage that asks the network is deferred, never run there", () => {
    const policy = { gates: { protected: {}, release: {}, "pull-request": {} } };
    expect(deferredStagesOf(policy, "protected")).toContain("supply-chain");
    expect(deferredStagesOf(policy, "release")).toContain("supply-chain");
    expect(deferredStagesOf(policy, "pull-request")).not.toContain("supply-chain");
    expect(deferredStagesOf(policy, "schedule")).not.toContain("supply-chain");
  });
});
