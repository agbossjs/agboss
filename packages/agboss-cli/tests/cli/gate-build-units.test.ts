/**
 * #1461, ADR-0042, decision 106: the `build` and `attest` stages of `gate run` — which trigger asks for which, what the build is
 * given, where the attester's key comes from, what the registry must say of it, and the exit code each failure keeps; the build and
 * the signature are given, so each rule is read on its own.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUILD_ATTESTATION_NAMESPACE, SignerRole } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    writeBuild: vi.fn(),
    attestedProfilesOf: vi.fn(),
    signWithSshKeygen: vi.fn(),
    publicKeyTextOf: vi.fn(),
    readTrust: vi.fn(),
    rootOf: vi.fn(),
    applicationPathOf: vi.fn(),
    attestationPayloadOf: vi.fn(),
    attestationProblemOf: vi.fn(),
    manifestHashOf: vi.fn(),
    publicKeyOfLine: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("../../src/build.js", () => ({
  writeBuild: lazy("writeBuild"),
  attestedProfilesOf: lazy("attestedProfilesOf"),
}));
vi.mock("../../src/eval/ssh-sign.js", () => ({
  signWithSshKeygen: lazy("signWithSshKeygen"),
  publicKeyTextOf: lazy("publicKeyTextOf"),
}));
vi.mock("../../src/eval/trust-store.js", () => ({ readTrust: lazy("readTrust") }));
vi.mock("../../src/eval/surfaces-cli.js", () => ({ rootOf: lazy("rootOf") }));
vi.mock("../../src/cli/application-path.js", () => ({
  applicationPathOf: lazy("applicationPathOf"),
}));
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  attestationPayloadOf: lazy("attestationPayloadOf"),
  attestationProblemOf: lazy("attestationProblemOf"),
  manifestHashOf: lazy("manifestHashOf"),
  publicKeyOfLine: lazy("publicKeyOfLine"),
}));

const { buildStages } = await import("../../src/cli/gate-build.js");

const contextOf = (values: OptionValues = {}, env: NodeJS.ProcessEnv = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "gate",
    values,
    positionals: ["run", "release"],
    io: { cwd: "/p", env: { ignored: "process" }, trustedEnv: env },
    say: () => undefined,
    warn: () => undefined,
  });
const policyOf = (parts: Record<string, unknown> = {}): GatesPolicy =>
  asFixture<GatesPolicy>(parts);
const BUILD = { outputDirectory: "dist-build", command: "npm run build" };
const stage = (name: string, status = "passed", exitCode = 0) => ({
  stage: name,
  status,
  exitCode,
});

const dir = mkdtempSync(join(tmpdir(), "agboss-gate-build-units-"));
const manifestFile = join(dir, "manifest.json");
const written = () => ({
  manifest: { name: "manifest", profiles: [] },
  manifestHash: "hash-unsigned",
  manifestFile,
});
const signer = (parts: Record<string, unknown> = {}) => ({
  key: { fingerprint: "SHA256:attester" },
  role: SignerRole.Attester,
  status: "active",
  ...parts,
});
const registry = (parts: Record<string, unknown> = {}) => ({
  findings: [],
  genesisHash: "genesis",
  signers: new Map([["a", signer()]]),
  records: [{ seq: 0 }, { seq: 4 }, { seq: 9 }],
  ...parts,
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.applicationPathOf.mockReturnValue({ file: "/p/src/app.ts", shown: "src/app.ts" });
  mocks.rootOf.mockReturnValue("/p");
  mocks.writeBuild.mockImplementation(() => Promise.resolve(written()));
  mocks.attestedProfilesOf.mockReturnValue(["prod"]);
  mocks.readTrust.mockReturnValue({ registry: registry() });
  mocks.publicKeyTextOf.mockReturnValue("ssh-ed25519 KEY");
  mocks.publicKeyOfLine.mockReturnValue({ fingerprint: "SHA256:attester" });
  mocks.manifestHashOf.mockImplementation((manifest: { attestation?: unknown }) =>
    manifest.attestation === undefined ? "hash-unsigned" : "hash-signed",
  );
  mocks.attestationPayloadOf.mockReturnValue("payload");
  mocks.signWithSshKeygen.mockReturnValue("signature");
  mocks.attestationProblemOf.mockReturnValue(undefined);
});

describe("which stages a trigger asks for", () => {
  it("are none where the policy declares no build", async () => {
    for (const trigger of ["pull-request", "protected", "release", "schedule"] as const)
      expect(
        await buildStages(
          contextOf(),
          trigger,
          policyOf({ gates: { [trigger]: { attest: ["prod"] } } }),
        ),
      ).toEqual({ stages: [] });
    expect(mocks.writeBuild).not.toHaveBeenCalled();
  });

  it("are none for a pull request or a schedule that attests nothing, though the policy declares a build", async () => {
    for (const trigger of ["pull-request", "schedule"] as const)
      expect(await buildStages(contextOf(), trigger, policyOf({ build: BUILD }))).toEqual({
        stages: [],
      });
    expect(mocks.writeBuild).not.toHaveBeenCalled();
  });

  it("are the build alone for a protected ref or a release that attests nothing", async () => {
    for (const trigger of ["protected", "release"] as const) {
      const outcome = await buildStages(contextOf(), trigger, policyOf({ build: BUILD }));

      expect(outcome).toEqual({ stages: [stage("build")], said: "build hash-unsigned" });
    }
  });

  it("are the build and the attestation for any trigger that lists the profiles it attests", async () => {
    for (const trigger of ["pull-request", "schedule"] as const) {
      mocks.signWithSshKeygen.mockClear();
      const outcome = await buildStages(
        contextOf({ "attest-key": "/keys/ci" }),
        trigger,
        policyOf({ build: BUILD, gates: { [trigger]: { attest: ["prod"] } } }),
      );

      expect(outcome.stages).toEqual([stage("build"), stage("attest")]);
      expect(mocks.signWithSshKeygen).toHaveBeenCalledTimes(1);
    }
  });
});

describe("a policy that has gates, but none for this trigger", () => {
  it("asks for the build alone of a protected ref, and for nothing of a pull request: the missing entry is no entry, not an error", async () => {
    const policy = policyOf({ build: BUILD, gates: { schedule: { attest: ["prod"] } } });

    expect(await buildStages(contextOf(), "protected", policy)).toEqual({
      stages: [stage("build")],
      said: "build hash-unsigned",
    });
    expect(await buildStages(contextOf(), "pull-request", policy)).toEqual({ stages: [] });
    expect((mocks.writeBuild.mock.calls[0]?.[1] as { selections: unknown[] }).selections).toEqual([
      undefined,
    ]);
  });

  it("asks for a build that a policy with none declares of no trigger, a protected one included: nothing is built", async () => {
    expect(await buildStages(contextOf(), "protected", policyOf({}))).toEqual({ stages: [] });
    expect(mocks.writeBuild).not.toHaveBeenCalled();
  });
});

describe("what the build is given", () => {
  it("is the project, the application, the output and the command of the policy, and the profiles every trigger attests", async () => {
    mocks.attestedProfilesOf.mockReturnValue(["a", "b"]);
    const policy = policyOf({ build: BUILD });
    const context = contextOf();

    await buildStages(context, "protected", policy);

    expect(mocks.writeBuild).toHaveBeenCalledWith(context, {
      root: "/p",
      applicationFile: "/p/src/app.ts",
      out: "dist-build",
      command: "npm run build",
      selections: [undefined],
      attested: ["a", "b"],
    });
    expect(mocks.attestedProfilesOf).toHaveBeenCalledWith(policy);
    expect(mocks.rootOf).toHaveBeenCalledWith(context, "/p/src/app.ts");
  });

  it("is, for a trigger that attests profiles, the canonical key of each as the selection", async () => {
    await buildStages(
      contextOf({ "attest-key": "/keys/ci" }),
      "release",
      policyOf({ build: BUILD, gates: { release: { attest: ["prod", "staging"] } } }),
    );

    const selections = (mocks.writeBuild.mock.calls[0]?.[1] as { selections: unknown[] })
      .selections;
    expect(selections).toHaveLength(2);
    expect(selections[0]).not.toBeUndefined();
  });

  it("carries the provenance of the packages when there is one, and no such field when there is none", async () => {
    const provenance = asFixture<NonNullable<Parameters<typeof buildStages>[3]>>({ packages: [] });

    await buildStages(contextOf(), "protected", policyOf({ build: BUILD }), provenance);
    await buildStages(contextOf(), "protected", policyOf({ build: BUILD }));

    expect(mocks.writeBuild.mock.calls[0]?.[1]).toMatchObject({ packageProvenance: provenance });
    expect("packageProvenance" in (mocks.writeBuild.mock.calls[1]?.[1] as object)).toBe(false);
  });
});

describe("the attester's key", () => {
  const policy = policyOf({ build: BUILD, gates: { release: { attest: ["prod"] } } });

  it("comes from --attest-key, else from AGBOSS_ATTESTER_KEY_PATH of the trusted environment", async () => {
    await buildStages(
      contextOf({ "attest-key": "/keys/option" }, { AGBOSS_ATTESTER_KEY_PATH: "/keys/env" }),
      "release",
      policy,
    );
    await buildStages(contextOf({}, { AGBOSS_ATTESTER_KEY_PATH: "/keys/env" }), "release", policy);

    expect(mocks.signWithSshKeygen.mock.calls.map((call) => call[0] as unknown)).toEqual([
      "/keys/option",
      "/keys/env",
    ]);
  });

  it("is a usage error, exit 2, at the attest stage, when none is named: the build before it stays passed", async () => {
    for (const context of [
      contextOf(),
      contextOf({}, { AGBOSS_ATTESTER_KEY_PATH: "" }),
      contextOf({ "attest-key": "" }),
    ]) {
      const outcome = await buildStages(context, "release", policy);

      expect(outcome.stages).toEqual([stage("build"), stage("attest", "failed", 2)]);
      expect(outcome.stop?.failedStage).toBe("attest");
      expect(outcome.stop?.failure).toMatchObject({
        kind: "usage",
        code: "usage.option-missing",
        message:
          "the attester's key is not named: --attest-key <file> or AGBOSS_ATTESTER_KEY_PATH (CI's own key, no hardware)",
      });
    }
    expect(mocks.signWithSshKeygen).not.toHaveBeenCalled();
  });
});

describe("the registry the attestation is checked against", () => {
  const policy = policyOf({ build: BUILD, gates: { release: { attest: ["prod"] } } });
  const context = () => contextOf({ "attest-key": "/keys/ci" });
  const stopOf = async () => (await buildStages(context(), "release", policy)).stop;

  it("is the one of the project, read at the root of its application", async () => {
    await stopOf();

    expect(mocks.readTrust).toHaveBeenCalledWith(expect.anything(), "/p");
  });

  it("must exist: a project with no registry, or a registry with no first record, attests nothing", async () => {
    for (const trust of [
      { registry: undefined },
      { registry: registry({ genesisHash: undefined }) },
    ]) {
      mocks.readTrust.mockReturnValue(trust);

      const stop = await stopOf();

      expect(stop?.failedStage).toBe("attest");
      expect(stop?.failure).toMatchObject({
        kind: "gate",
        code: "gate.attest-registry",
        message: "the build is not attested: the project has no signers registry (signers.jsonl)",
      });
    }
  });

  it("must verify: an error of the registry stops it, naming the first, and a warning does not", async () => {
    mocks.readTrust.mockReturnValue({
      registry: registry({
        findings: [
          { severity: "warning", message: "old key" },
          { severity: "error", message: "pin mismatch" },
          { severity: "error", message: "later" },
        ],
      }),
    });

    const stop = await stopOf();

    expect(stop?.failure).toMatchObject({
      code: "gate.attest-registry",
      message: "the build is not attested: the registry does not verify (pin mismatch)",
    });
    mocks.readTrust.mockReturnValue({
      registry: registry({ findings: [{ severity: "warning", message: "old key" }] }),
    });
    expect(await stopOf()).toBeUndefined();
  });

  it("must hold the key as an active attester: a key it does not know, another role, or a revoked one is refused", async () => {
    const message =
      "the attester's key is not an active attester of the registry: agboss signers add --role attester";
    for (const signers of [
      new Map(),
      new Map([["a", signer({ key: { fingerprint: "SHA256:other" } })]]),
      new Map([["a", signer({ role: SignerRole.Approver })]]),
      new Map([["a", signer({ status: "revoked" })]]),
    ]) {
      mocks.readTrust.mockReturnValue({ registry: registry({ signers }) });

      const stop = await stopOf();

      expect(stop?.failure).toMatchObject({ kind: "gate", code: "gate.attest-signer", message });
    }
    mocks.readTrust.mockReturnValue({ registry: registry() });
    mocks.publicKeyOfLine.mockReturnValue(undefined);
    expect((await stopOf())?.failure).toMatchObject({ code: "gate.attest-signer" });
  });

  it("is asked for the fingerprint of the key's public text", async () => {
    await stopOf();

    expect(mocks.publicKeyTextOf).toHaveBeenCalledWith("/keys/ci");
    expect(mocks.publicKeyOfLine).toHaveBeenCalledWith("ssh-ed25519 KEY");
  });
});

describe("the attestation", () => {
  const policy = policyOf({ build: BUILD, gates: { release: { attest: ["prod"] } } });
  const run = () =>
    buildStages(contextOf({ "attest-key": "/keys/ci" }, { PATH: "/bin" }), "release", policy);

  it("signs the manifest's hash with the registry's genesis and its last sequence, in the attestation namespace, with the trusted environment", async () => {
    await run();

    expect(mocks.attestationPayloadOf).toHaveBeenCalledWith("hash-unsigned", "genesis", 9);
    expect(mocks.signWithSshKeygen).toHaveBeenCalledWith(
      "/keys/ci",
      BUILD_ATTESTATION_NAMESPACE,
      "payload",
      { PATH: "/bin" },
    );
  });

  it("starts the sequence at 0 for a registry that holds no record", async () => {
    mocks.readTrust.mockReturnValue({ registry: registry({ records: [] }) });

    await run();

    expect(mocks.attestationPayloadOf).toHaveBeenCalledWith("hash-unsigned", "genesis", 0);
  });

  it("writes the manifest with the attestation into its file, and says its hash", async () => {
    const outcome = await run();

    expect(outcome).toEqual({
      stages: [stage("build"), stage("attest")],
      said: "attested hash-signed",
    });
    const attested = {
      name: "manifest",
      profiles: [],
      attestation: {
        signer: "SHA256:attester",
        registryGenesisHash: "genesis",
        registrySequence: 9,
        signature: "signature",
      },
    };
    expect(readFileSync(manifestFile, "utf8")).toBe(`${JSON.stringify(attested, null, 2)}\n`);
    expect(mocks.attestationProblemOf).toHaveBeenCalledWith(
      attested,
      expect.objectContaining({ genesisHash: "genesis" }),
    );
  });

  it("is refused where it does not verify against the registry: exit 7, at the attest stage, and the file is not rewritten", async () => {
    writeFileSync(manifestFile, "untouched");
    mocks.attestationProblemOf.mockReturnValue({ message: "signature mismatch" });

    const outcome = await run();

    expect(outcome.stages).toEqual([stage("build"), stage("attest", "failed", 7)]);
    expect(outcome.stop?.failure).toMatchObject({
      kind: "gate",
      code: "gate.attest-invalid",
      message: "the attestation does not verify: signature mismatch",
    });
    expect(readFileSync(manifestFile, "utf8")).toBe("untouched");
  });
});

describe("a stage that fails", () => {
  const policy = policyOf({ build: BUILD });

  it("keeps its layer's exit code and names the build as the stage that failed", async () => {
    const { CliError } = await import("../../src/cli/errors.js");
    mocks.writeBuild.mockRejectedValue(new CliError("compatibility", "build.x", "no"));

    const outcome = await buildStages(contextOf(), "protected", policy);

    expect(outcome.stages).toEqual([stage("build", "failed", 6)]);
    expect(outcome.stop).toMatchObject({ failedStage: "build", failure: { code: "build.x" } });
  });

  it("is rethrown when it is no failure of the CLI's own", async () => {
    mocks.writeBuild.mockRejectedValue(new Error("disk on fire"));

    await expect(buildStages(contextOf(), "protected", policy)).rejects.toThrow("disk on fire");
  });
});
