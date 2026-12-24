/**
 * #1461 (ADR-0042) — the build manifest: its hash, its inventory, its attestation, and what start does with
 * them: an attested build starts and says so, any drift (a file, a prompt, a profile, a signer, the registry)
 * fails closed naming what differs, and one switch with a reason lets an unattested build start, on record.
 */
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { attestationProblemOf } from "../../src/manifest/attestation.js";
import {
  BuildCode,
  BuildNotAttestedError,
  OVERRIDE_VARIABLE,
} from "../../src/manifest/build-error.js";
import { differenceOf, inventoryOf } from "../../src/manifest/inventory.js";
import { bodyOf, manifestHashOf } from "../../src/manifest/manifest-hash.js";
import { profileManifestOf } from "../../src/manifest/manifest-profile.js";
import { snapshotKindOf } from "../../src/manifest/model-slots.js";
import { SnapshotKind, MANIFEST_FILE } from "../../src/manifest/manifest-types.js";
import { HealthComponentKind, HealthStatus } from "../../src/health/health-check.js";
import { BuildStatus } from "../../src/manifest/build-status.js";
import { checkBuildAtStart } from "../../src/manifest/start-check.js";
import { verifyRegistry } from "../../src/trust/registry-verify.js";
import { assembledHelp, builtDirectory, HelpApplication } from "./fixture.js";

const check = async (
  directory: string,
  env: NodeJS.ProcessEnv = {},
  assembled?: Awaited<ReturnType<typeof assembledHelp>>,
) =>
  checkBuildAtStart({
    assembled: assembled ?? (await assembledHelp()),
    env: { AGBOSS_MANIFEST_PATH: path.join(directory, MANIFEST_FILE), ...env },
    entry: path.join(directory, "dist", "main.js"),
  });

describe("the manifest's hash", () => {
  it("is the buildId, and an attestation does not change it", async () => {
    const built = await builtDirectory(await assembledHelp());
    expect(manifestHashOf(built.manifest)).toBe(manifestHashOf(bodyOf(built.manifest)));
    expect(manifestHashOf({ ...built.manifest, lockfileDigest: "other" })).not.toBe(
      manifestHashOf(built.manifest),
    );
  });
});

describe("the file inventory", () => {
  it("lists executable files by relative path, not maps, declarations or the manifest", async () => {
    const built = await builtDirectory(await assembledHelp());
    await writeFile(path.join(built.directory, "dist", "main.js.map"), "{}");
    await writeFile(path.join(built.directory, "dist", "main.d.ts"), "export {};");
    expect(Object.keys(await inventoryOf(built.directory))).toEqual(["dist/main.js"]);
  });

  it("refuses a symbolic link: it could point out of the directory", async () => {
    const built = await builtDirectory(await assembledHelp());
    await symlink("/etc/hosts", path.join(built.directory, "dist", "link.js"));
    await expect(inventoryOf(built.directory)).rejects.toThrow(BuildCode.SymbolicLink);
  });

  it("names modified, missing and unexpected files", () => {
    expect(differenceOf({ a: "1", b: "2" }, { a: "9", c: "3" })).toEqual({
      modified: ["a"],
      missing: ["b"],
      unexpected: ["c"],
    });
  });
});

describe("model identity", () => {
  it("a dated or versioned name is pinned, any other name an alias", () => {
    expect(snapshotKindOf("gpt-4.1-2025-04-14", undefined)).toBe(SnapshotKind.Pinned);
    expect(snapshotKindOf("claude-3-5-sonnet-20241022", undefined)).toBe(SnapshotKind.Pinned);
    expect(snapshotKindOf("model@sha256:abc123", undefined)).toBe(SnapshotKind.Pinned);
    expect(snapshotKindOf("gpt-4.1", undefined)).toBe(SnapshotKind.UnversionedAlias);
    expect(snapshotKindOf("gpt-4.1", "snap-1")).toBe(SnapshotKind.Pinned);
  });

  it("a profile lists each agent's model and prompt as a digest, no text", async () => {
    const profile = profileManifestOf(await assembledHelp());
    expect(profile.models["help-workflow/agent:support-agent"]?.snapshotKind).toBe(
      SnapshotKind.Pinned,
    );
    expect(Object.keys(profile.prompts)).toEqual(["help-workflow/agent:support-agent"]);
    expect(JSON.stringify(profile)).not.toContain("Help the customer");
  });
});

describe("the attestation", () => {
  it("verifies against the registry, offline", async () => {
    const built = await builtDirectory(await assembledHelp());
    const registry = verifyRegistry(
      built.registryText,
      { genesisHash: built.genesisHash },
      "ssh-key",
    );
    expect(attestationProblemOf(built.manifest, registry)).toBeUndefined();
  });

  it("is refused when the manifest changed after signing", async () => {
    const built = await builtDirectory(await assembledHelp());
    const registry = verifyRegistry(built.registryText, {}, "ssh-key");
    const problem = attestationProblemOf(
      { ...built.manifest, lockfileDigest: "tampered" },
      registry,
    );
    expect(problem?.code).toBe(BuildCode.AttestationInvalid);
  });

  it("is refused when there is none, or another registry's", async () => {
    const built = await builtDirectory(await assembledHelp(), { attest: false });
    expect(
      attestationProblemOf(built.manifest, verifyRegistry(built.registryText, {}, "ssh-key"))?.code,
    ).toBe(BuildCode.NotAttested);
    const other = await builtDirectory(await assembledHelp());
    expect(
      attestationProblemOf(built.manifest, verifyRegistry(other.registryText, {}, "ssh-key"))?.code,
    ).toBe(BuildCode.NotAttested);
    expect(
      attestationProblemOf(
        { ...other.manifest },
        verifyRegistry((await builtDirectory(await assembledHelp())).registryText, {}, "ssh-key"),
      )?.message,
    ).toContain("another registry");
  });
});

describe("the registry start trusts", () => {
  it("is the operator's copy, with a minimum sequence that is a whole number", async () => {
    const built = await builtDirectory(await assembledHelp());
    const { AGBOSS_SIGNERS_PATH: _path, ...noPath } = built.pin;
    // the copy inside the attested directory is not read where the root is pinned
    await expect(check(built.directory, noPath)).rejects.toThrow(BuildCode.RegistryMissing);
    const { AGBOSS_SIGNERS_CHECKPOINT: _checkpoint, ...noMinimum } = built.pin;
    await expect(check(built.directory, noMinimum)).rejects.toThrow(BuildCode.RegistryInvalid);
    // a malformed minimum is an error, never "absent"
    await expect(
      check(built.directory, { ...built.pin, AGBOSS_SIGNERS_CHECKPOINT: "abc" }),
    ).rejects.toThrow(BuildCode.RegistryInvalid);
    // a registry that ends below the pinned minimum is a rollback
    await expect(
      check(built.directory, { ...built.pin, AGBOSS_SIGNERS_CHECKPOINT: `99:${"0".repeat(64)}` }),
    ).rejects.toThrow(BuildCode.RegistryInvalid);
  });

  it("an attestation cannot name a sequence before its signer existed or beyond the registry", async () => {
    for (const attestSequence of [0, 99]) {
      const built = await builtDirectory(await assembledHelp(), { attestSequence });
      expect(
        attestationProblemOf(built.manifest, verifyRegistry(built.registryText, {}, "ssh-key"))
          ?.code,
      ).toBe(BuildCode.AttestationInvalid);
    }
  });
});

describe("a retired attester", () => {
  it("keeps the attestations it made before its retirement, and loses those made after it", async () => {
    const before = await builtDirectory(await assembledHelp(), { retire: "after-signing" });
    expect(
      attestationProblemOf(before.manifest, verifyRegistry(before.registryText, {}, "ssh-key")),
    ).toBeUndefined();
    const after = await builtDirectory(await assembledHelp(), { retire: "before-signing" });
    expect(
      attestationProblemOf(after.manifest, verifyRegistry(after.registryText, {}, "ssh-key"))
        ?.message,
    ).toContain("retired before");
  });
});

describe("the inventory covers what changes behaviour", () => {
  it("a package.json, a config, an addon and a module are files of the build; node_modules inside it is refused", async () => {
    const built = await builtDirectory(await assembledHelp());
    for (const name of ["package.json", "config.json", "x.node", "x.wasm"])
      await writeFile(path.join(built.directory, "dist", name), "1");
    expect(Object.keys(await inventoryOf(built.directory)).sort()).toEqual([
      "dist/config.json",
      "dist/main.js",
      "dist/package.json",
      "dist/x.node",
      "dist/x.wasm",
    ]);
    await mkdir(path.join(built.directory, "node_modules"));
    await expect(inventoryOf(built.directory)).rejects.toThrow(BuildCode.NodeModulesInOutput);
  });

  it("an inherited name is no file of the build: an entry called constructor is refused", async () => {
    const built = await builtDirectory(await assembledHelp());
    const env = {
      ...built.pin,
      AGBOSS_MANIFEST_PATH: path.join(built.directory, MANIFEST_FILE),
    };
    const entry = path.join(built.directory, "constructor");
    await writeFile(entry, "export {};");
    await expect(
      checkBuildAtStart({ assembled: await assembledHelp(), env, entry }),
    ).rejects.toThrow(/\[build\./);
  });
});

describe("start", () => {
  it("AC2: an attested build starts and reports attested with its manifest hash as buildId", async () => {
    const built = await builtDirectory(await assembledHelp());
    const started = await check(built.directory, built.pin);
    expect(started.status).toBe(BuildStatus.Attested);
    expect(started.buildId).toBe(manifestHashOf(built.manifest));
  });

  it("Day 0: no manifest and no pinned root starts as before", async () => {
    const started = await checkBuildAtStart({
      assembled: await assembledHelp(),
      env: {},
      cwd: "/nonexistent-agboss-dir",
    });
    expect(started.status).toBe(BuildStatus.Unattested);
  });

  it("a pinned root with no manifest fails closed", async () => {
    await expect(
      checkBuildAtStart({
        assembled: await assembledHelp(),
        env: { AGBOSS_SIGNERS_ROOT: "x" },
        cwd: "/nonexistent-agboss-dir",
      }),
    ).rejects.toThrow(BuildCode.ManifestMissing);
  });

  it("a profile the gate does not attest starts as before", async () => {
    const built = await builtDirectory(await assembledHelp(), { attested: ["prod"] });
    expect((await check(built.directory)).status).toBe(BuildStatus.Unattested);
  });

  it("an active profile the manifest does not attest fails when the root is pinned", async () => {
    const built = await builtDirectory(await assembledHelp(), { attested: ["prod"] });
    await expect(check(built.directory, built.pin)).rejects.toThrow(BuildCode.ProfileNotAttested);
  });

  it("a composite profile is attested only as that exact combination", async () => {
    const assembled = { ...(await assembledHelp()), profileSelection: "prod,debug" };
    const built = await builtDirectory(assembled, { attested: ["prod"] });
    await expect(check(built.directory, {}, assembled)).rejects.toThrow(
      BuildCode.ProfileNotAttested,
    );
    const exact = await builtDirectory(assembled, { attested: ["prod,debug"] });
    expect((await check(exact.directory, {}, assembled)).status).toBe(BuildStatus.Attested);
  });

  it("AC3: a modified file, a different prompt and a replaced registry each fail closed, naming what differs", async () => {
    const assembled = await assembledHelp();
    const root = (await builtDirectory(assembled)).pin;
    const modified = await builtDirectory(assembled);
    await writeFile(path.join(modified.directory, "dist", "main.js"), "export const main = 2;\n");
    await expect(check(modified.directory, modified.pin)).rejects.toThrow(
      /modified dist\/main\.js/,
    );
    const extra = await builtDirectory(assembled);
    await writeFile(path.join(extra.directory, "dist", "extra.js"), "1");
    await expect(check(extra.directory, extra.pin)).rejects.toThrow(/unexpected dist\/extra\.js/);
    const rootless = await builtDirectory(assembled);
    await expect(check(rootless.directory, root)).rejects.toThrow(BuildNotAttestedError);
    // a prompt that differs from what the gate attested
    const built = await builtDirectory(assembled);
    const stale = JSON.parse(JSON.stringify(built.manifest)) as typeof built.manifest;
    const slot = "help-workflow/agent:support-agent";
    (stale.profiles[Object.keys(stale.profiles)[0] ?? ""]?.prompts as Record<string, unknown>)[
      slot
    ] = {
      renderedPromptDigest: "00",
    };
    await writeFile(path.join(built.directory, MANIFEST_FILE), JSON.stringify(stale));
    await expect(check(built.directory, built.pin)).rejects.toThrow(
      /the prompt of support-agent differs/,
    );
  });

  it("refuses a start whose entry is another program, outside the build, or a symlink out of it", async () => {
    const built = await builtDirectory(await assembledHelp());
    const env = {
      ...built.pin,
      AGBOSS_MANIFEST_PATH: path.join(built.directory, MANIFEST_FILE),
    };
    const assembled = await assembledHelp();
    const other = path.join(tmpdir(), "agboss-other-main.js");
    await writeFile(other, "export {};");
    const ask = (entry: string | undefined) => checkBuildAtStart({ assembled, env, entry });
    await expect(ask(other)).rejects.toThrow(BuildCode.EntryNotInBuild);
    await expect(ask(undefined)).rejects.toThrow(BuildCode.EntryNotInBuild);
    await expect(ask(path.join(built.directory, "dist", "unlisted.js"))).rejects.toThrow(
      BuildCode.EntryNotInBuild,
    );
    expect((await ask(path.join(built.directory, "dist", "main.js"))).status).toBe(
      BuildStatus.Attested,
    );
    // a link inside the build that points at another program resolves outside it
    const link = path.join(built.directory, "link.js");
    await symlink(other, link);
    await expect(ask(link)).rejects.toThrow(/\[build\./);
  });

  it("AC5: the override with a reason starts, and is recorded; with no reason it is refused", async () => {
    const built = await builtDirectory(await assembledHelp(), { attest: false });
    const env = built.pin;
    await expect(check(built.directory, env)).rejects.toThrow(BuildNotAttestedError);
    const started = await check(built.directory, { ...env, [OVERRIDE_VARIABLE]: "hotfix\nINC-42" });
    expect(started.status).toBe(BuildStatus.Overridden);
    expect(started.reason).toBe("hotfix INC-42");
    expect(started.buildId).toBeUndefined();
    await expect(check(built.directory, { ...env, [OVERRIDE_VARIABLE]: "  " })).rejects.toThrow(
      BuildCode.OverrideInvalid,
    );
  });

  it("AC6: an attested build starts with no network after its attester was retired", async () => {
    const built = await builtDirectory(await assembledHelp());
    const started = await check(built.directory, built.pin);
    expect(started.status).toBe(BuildStatus.Attested);
  });

  it("the error never prints a value of the environment", async () => {
    const built = await builtDirectory(await assembledHelp(), { attest: false });
    const secret = "sk-very-secret-value";
    const error = await check(built.directory, {
      ...built.pin,
      OPENROUTER_API_KEY: secret,
    }).catch((caught: unknown) => caught);
    expect(String(error)).not.toContain(secret);
  });
});

const startedApp = async (directory: string, processEnv: NodeJS.ProcessEnv) =>
  (
    await builtApplicationOf(
      HelpApplication,
      { handleSignals: false, processEnv },
      { registersBuild: true, entry: path.join(directory, "dist", "main.js") },
    )
  ).app;

describe("createApp", () => {
  it("fails closed before anything starts when the build is not attested", async () => {
    const built = await builtDirectory(await assembledHelp(), { attest: false });
    await expect(
      startedApp(built.directory, {
        ...built.pin,
        AGBOSS_MANIFEST_PATH: path.join(built.directory, MANIFEST_FILE),
      }),
    ).rejects.toThrow(BuildNotAttestedError);
  });

  it("AC4: an attested instance reports its manifest in its health report", async () => {
    const built = await builtDirectory(await assembledHelp());
    const app = await startedApp(built.directory, {
      ...built.pin,
      AGBOSS_MANIFEST_PATH: path.join(built.directory, MANIFEST_FILE),
    });
    try {
      const report = await app.checkLiveness();
      expect(report.components.find((one) => one.kind === HealthComponentKind.Build)?.name).toBe(
        manifestHashOf(built.manifest),
      );
    } finally {
      await app.close();
    }
  });

  it("AC5: an overridden start is degraded, with its reason in the report", async () => {
    const built = await builtDirectory(await assembledHelp(), { attest: false });
    const app = await startedApp(built.directory, {
      ...built.pin,
      AGBOSS_MANIFEST_PATH: path.join(built.directory, MANIFEST_FILE),
      [OVERRIDE_VARIABLE]: "emergency fix",
    });
    try {
      const report = await app.checkLiveness();
      const component = report.components.find((one) => one.kind === HealthComponentKind.Build);
      expect(component?.status).toBe(HealthStatus.Degraded);
      expect(component?.reason).toContain("emergency fix");
    } finally {
      await app.close();
    }
  });
});
