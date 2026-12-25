/**
 * #1461 — the parts of the manifest's check one by one: the attestation against a registry as it stands, the
 * override and the manifest file start reads, the errors' words, the inventory, the guard of a served snapshot and
 * the build's line in the start log.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildOf, logBuild } from "../../src/application/instance-build.js";
import type { InstanceSeams } from "../../src/application/instance-seams.js";
import { attestationOf, attestationProblemOf } from "../../src/manifest/attestation.js";
import {
  BuildCode,
  BuildError,
  BuildNotAttestedError,
  buildRefusalOf,
  OVERRIDE_VARIABLE,
} from "../../src/manifest/build-error.js";
import { BuildStatus, UNATTESTED_BUILD } from "../../src/manifest/build-status.js";
import { differenceOf, inventoryOf, isSame } from "../../src/manifest/inventory.js";
import { runtimeArtifactDigestOf } from "../../src/manifest/manifest-hash.js";
import {
  BUILD_ATTESTATION_NAMESPACE,
  MANIFEST_FILE,
  type BuildManifest,
} from "../../src/manifest/manifest-types.js";
import { checkBuildAtStart, overrideReasonOf } from "../../src/manifest/start-check.js";
import { canonicalDigest } from "../../src/trust/canonical.js";
import { SignerRole, type VerifiedRegistry } from "../../src/trust/registry.js";
import { publicKeyOfNode } from "../../src/trust/ssh-key.js";
import { servedModelOf, snapshotGuardOf } from "../../src/run/snapshot-guard.js";
import { assembledHelp, builtDirectory } from "./fixture.js";
import { asFixture } from "../helpers/as-fixture.js";

describe("the names the manifest is written under", () => {
  it("are the ones its tools and operators know", () => {
    expect(BUILD_ATTESTATION_NAMESPACE).toBe("agboss.build-attestation.v1");
    expect(OVERRIDE_VARIABLE).toBe("AGBOSS_UNATTESTED_START_REASON");
    expect(MANIFEST_FILE).toBe("agboss.manifest.json");
  });

  it("the digest of the files is the digest of their inventory", () => {
    const files = { "dist/a.js": "1", "dist/b.js": "2" };
    expect(runtimeArtifactDigestOf(files)).toBe(canonicalDigest(files));
    expect(runtimeArtifactDigestOf(files)).not.toBe(runtimeArtifactDigestOf({}));
  });
});

describe("the errors of a build", () => {
  it("a build error is named, coded and its message leads with the code", () => {
    const error = new BuildError(BuildCode.ManifestInvalid, "words");
    expect(error.name).toBe("BuildError");
    expect(error.code).toBe(BuildCode.ManifestInvalid);
    expect(error.message).toBe(`[${BuildCode.ManifestInvalid}] words`);
  });

  it("a build's refusal is its text, of a refused start too; any other error is none", () => {
    expect(buildRefusalOf(new BuildError(BuildCode.ManifestInvalid, "words"))).toBe(
      `[${BuildCode.ManifestInvalid}] words`,
    );
    const problem = { code: BuildCode.FilesDiffer, message: "one" };
    expect(buildRefusalOf(new BuildNotAttestedError([problem]))).toContain("not attested: one");
    expect(buildRefusalOf(new Error("the disk is full"))).toBeUndefined();
  });

  it("a refused start lists every problem and says how to go on, under the first one's code", () => {
    const error = new BuildNotAttestedError([
      { code: BuildCode.FilesDiffer, message: "one" },
      { code: BuildCode.CoreVersion, message: "two" },
    ]);
    expect(error.name).toBe("BuildNotAttestedError");
    expect(error.code).toBe(BuildCode.FilesDiffer);
    expect(error.problems).toHaveLength(2);
    expect(error.message).toBe(
      `[${BuildCode.FilesDiffer}] not attested: one; two — start the build the gate attested, or start on purpose with AGBOSS_UNATTESTED_START_REASON=<reason> (the reason is recorded)`,
    );
  });

  it("a refused start with no problem listed is not attested", () => {
    expect(new BuildNotAttestedError([]).code).toBe(BuildCode.NotAttested);
  });
});

const GENESIS = "g".repeat(64);

/** An attester's key and a registry as it stands, which the attestation is checked against. */
function world(
  registry: { records?: readonly object[] } = {},
  signer: { status?: string; role?: SignerRole } = {},
) {
  const pair = generateKeyPairSync("ed25519");
  const key = publicKeyOfNode(pair.publicKey);
  const verified = asFixture<VerifiedRegistry>({
    genesisHash: GENESIS,
    findings: [],
    records: [
      { op: "genesis", seq: 0, signer: { id: "root" } },
      { op: "add", seq: 1, signer: { id: "ci" } },
      { op: "add", seq: 2, signer: { id: "other" } },
    ],
    signers: new Map([
      [
        "ci",
        {
          id: "ci",
          key,
          role: signer.role ?? SignerRole.Attester,
          status: signer.status ?? "active",
        },
      ],
    ]),
    ...registry,
  });
  const manifest = asFixture<BuildManifest>({
    formatVersion: 2,
    lockfileDigest: "lock",
    files: {},
  });
  const attested = (sequence: number, genesisHash = GENESIS): BuildManifest => ({
    ...manifest,
    attestation: attestationOf(
      manifest,
      { privateKey: pair.privateKey, publicKey: key },
      {
        genesisHash,
        sequence,
      },
    ),
  });
  return { pair, key, verified, manifest, attested };
}

describe("the attestation against a registry", () => {
  it("counts when its signer is an active attester and its sequence lies between its addition and the head", () => {
    const { verified, attested } = world();
    for (const sequence of [1, 2])
      expect(attestationProblemOf(attested(sequence), verified)).toBeUndefined();
  });

  it("is refused in these words: none, another registry, an unknown key, a key that is no attester, a revoked one", () => {
    const { verified, attested, manifest } = world();
    expect(attestationProblemOf(manifest, verified)).toStrictEqual({
      code: BuildCode.NotAttested,
      message: "the manifest carries no attestation",
    });
    expect(attestationProblemOf(attested(1, "x".repeat(64)), verified)?.message).toBe(
      "the attestation is bound to another registry",
    );
    const unknown = world({}, {});
    (unknown.verified.signers as Map<string, unknown>).clear();
    expect(attestationProblemOf(unknown.attested(1), unknown.verified)).toStrictEqual({
      code: BuildCode.AttestationInvalid,
      message: "the attestation is signed by a key no registered signer holds",
    });
    const approver = world({}, { role: SignerRole.Approver });
    expect(attestationProblemOf(approver.attested(1), approver.verified)).toStrictEqual({
      code: BuildCode.AttestationInvalid,
      message: "ci is not an attester",
    });
    const revoked = world({}, { status: "revoked" });
    expect(attestationProblemOf(revoked.attested(1), revoked.verified)).toStrictEqual({
      code: BuildCode.AttestationInvalid,
      message: "ci's key is revoked",
    });
  });

  it("names a sequence outside the signer's life, or no whole number, as one the signer did not exist at", () => {
    const { verified, attested } = world();
    const message =
      "the attestation names a registry sequence its signer did not exist at, or one beyond the registry";
    for (const sequence of [0, 3, -1, 1.5, 2 ** 60])
      expect(attestationProblemOf(attested(sequence), verified), String(sequence)).toStrictEqual({
        code: BuildCode.AttestationInvalid,
        message,
      });
  });

  it("reads the addition of its signer from the add or genesis record of that id, never another's or another op's", () => {
    const early = world({
      records: [
        { op: "retire", seq: 0, signer: { id: "ci" } },
        { op: "add", seq: 1, signer: { id: "ci" } },
        { op: "add", seq: 2, signer: { id: "other" } },
      ],
    });
    expect(attestationProblemOf(early.attested(0), early.verified)?.code).toBe(
      BuildCode.AttestationInvalid,
    );
    expect(attestationProblemOf(early.attested(1), early.verified)).toBeUndefined();

    const first = world({
      records: [
        { op: "add", seq: 0, signer: { id: "other" } },
        { op: "genesis", seq: 1, signer: { id: "ci" } },
      ],
    });
    expect(attestationProblemOf(first.attested(1), first.verified)).toBeUndefined();
    expect(attestationProblemOf(first.attested(0), first.verified)?.code).toBe(
      BuildCode.AttestationInvalid,
    );
  });

  it("is refused, not a crash, where the registry holds no record of the signer or none at all", () => {
    for (const records of [[], [{ op: "genesis", seq: 0, signer: { id: "root" } }]]) {
      const { verified, attested } = world({ records });
      expect(attestationProblemOf(attested(0), verified)?.code).toBe(BuildCode.AttestationInvalid);
    }
  });

  it("keeps what a retired attester made before its retirement, by the record that retired that id", () => {
    const records = [
      { op: "genesis", seq: 0, signer: { id: "root" } },
      { op: "add", seq: 1, signer: { id: "ci" } },
      { op: "retire", seq: 2, signer: { id: "other" } },
      { op: "retire", seq: 5, signer: { id: "ci" } },
      { op: "add", seq: 6, signer: { id: "later" } },
    ];
    const { verified, attested } = world({ records }, { status: "retired" });
    expect(attestationProblemOf(attested(4), verified)).toBeUndefined();
    expect(attestationProblemOf(attested(3), verified)).toBeUndefined();
    expect(attestationProblemOf(attested(5), verified)).toStrictEqual({
      code: BuildCode.AttestationInvalid,
      message: "ci's key was retired before this attestation was made",
    });
  });

  it("refuses every attestation of a key said to be retired that no record retires", () => {
    const { verified, attested } = world({}, { status: "retired" });
    expect(attestationProblemOf(attested(1), verified)?.message).toBe(
      "ci's key was retired before this attestation was made",
    );
  });

  it("refuses a signature that does not verify, or one made by another key than the signer it names", () => {
    const { verified, attested, manifest, key } = world();
    const valid = attested(1);
    const tampered = {
      ...valid,
      lockfileDigest: "changed",
    } as BuildManifest;
    expect(attestationProblemOf(tampered, verified)).toStrictEqual({
      code: BuildCode.AttestationInvalid,
      message: "the attestation's signature does not verify",
    });
    const stranger = generateKeyPairSync("ed25519");
    const strangerKey = publicKeyOfNode(stranger.publicKey);
    const forged: BuildManifest = {
      ...manifest,
      attestation: {
        ...attestationOf(
          manifest,
          { privateKey: stranger.privateKey, publicKey: strangerKey },
          {
            genesisHash: GENESIS,
            sequence: 1,
          },
        ),
        signer: key.fingerprint,
      },
    };
    expect(attestationProblemOf(forged, verified)?.message).toBe(
      "the attestation's signature does not verify",
    );
  });
});

describe("the override's reason", () => {
  const reasonOf = (value: string | undefined) =>
    overrideReasonOf(value === undefined ? {} : { [OVERRIDE_VARIABLE]: value });

  it("is none where the variable is unset or empty", () => {
    expect(reasonOf(undefined)).toBeUndefined();
    expect(reasonOf("")).toBeUndefined();
  });

  it("is one line of printable text: a run of control characters is one space, the edges are trimmed", () => {
    expect(reasonOf("a\u0001\u0002\nb")).toBe("a b");
    expect(reasonOf("\n hotfix \t")).toBe("hotfix");
  });

  it("is bounded at two hundred characters", () => {
    expect(reasonOf("x".repeat(200))).toHaveLength(200);
    expect(reasonOf("x".repeat(201))).toBe("x".repeat(200));
    expect(reasonOf("x".repeat(500))).toHaveLength(200);
  });

  it("is refused when it holds nothing but blanks, in these words", () => {
    expect(() => reasonOf("  \n\t ")).toThrow(
      `[${BuildCode.OverrideInvalid}] AGBOSS_UNATTESTED_START_REASON is set with no reason — name why this build starts unattested`,
    );
  });
});

describe("the manifest file start reads", () => {
  const start = async (
    write: (directory: string) => Promise<void> | void,
    options: { env?: NodeJS.ProcessEnv; entry?: string; cwd?: string } = {},
  ) => {
    const directory = await mkdtemp(path.join(tmpdir(), "agboss-manifest-"));
    await write(directory);
    return checkBuildAtStart({
      assembled: await assembledHelp(),
      env: { AGBOSS_MANIFEST_PATH: path.join(directory, MANIFEST_FILE), ...options.env },
      cwd: options.cwd ?? directory,
      entry: options.entry,
    });
  };
  const failure = async (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );

  it("refuses text that is no JSON, and JSON that is no manifest, each in its words", async () => {
    const text = (content: string) => (directory: string) =>
      writeFile(path.join(directory, MANIFEST_FILE), content);
    expect((await failure(start(text("{nope"))))?.message).toBe(
      `[${BuildCode.ManifestInvalid}] ${MANIFEST_FILE} is not readable JSON`,
    );
    for (const content of ["null", "5", '"text"', "[]", '{"formatVersion":1}', '{"profiles":1}'])
      expect((await failure(start(text(content))))?.message, content).toBe(
        `[${BuildCode.ManifestInvalid}] ${MANIFEST_FILE} is not a build manifest`,
      );
    await expect(start(() => undefined)).rejects.toThrow(
      `[${BuildCode.ManifestInvalid}] ${MANIFEST_FILE} is not readable JSON`,
    );
  });

  describe("a format this build does not read", () => {
    const written = (body: object) => (directory: string) =>
      writeFile(path.join(directory, MANIFEST_FILE), JSON.stringify({ profiles: {}, ...body }));
    const refusalOf = (format: string) =>
      `[${BuildCode.FormatUnsupported}] ${MANIFEST_FILE} has format ${format}, this version reads 2: build and attest again with this version (\`agboss gate run <trigger>\` of the trigger that attests the profile; \`agboss build\` alone writes it unsigned). ${OVERRIDE_VARIABLE} does not let a manifest of another format through`;

    it("is refused for a profile the gate attests, naming both formats and what to run", async () => {
      const held = { formatVersion: 1, policyAttestedProfiles: ["dev"] };
      expect((await failure(start(written(held))))?.message).toBe(refusalOf("1"));
    });

    it("is refused where the root is pinned, or where it does not say what the gate attests", async () => {
      const pinned = { env: { AGBOSS_SIGNERS_ROOT: "x" } };
      const other = { formatVersion: 1, policyAttestedProfiles: ["prod"] };
      expect((await failure(start(written(other), pinned)))?.message).toBe(refusalOf("1"));
      expect((await failure(start(written({}))))?.message).toBe(refusalOf("undefined"));
      for (const policyAttestedProfiles of ["prod", [1], null])
        await expect(start(written({ formatVersion: 1, policyAttestedProfiles }))).rejects.toThrow(
          BuildCode.FormatUnsupported,
        );
    });

    it("is refused with an override reason too, which its message says", async () => {
      const held = { formatVersion: 1, policyAttestedProfiles: ["dev"] };
      const reasoned = { env: { [OVERRIDE_VARIABLE]: "hotfix" } };
      expect((await failure(start(written(held), reasoned)))?.message).toBe(refusalOf("1"));
    });

    it("does not stop a profile the gate does not attest: an old manifest lies beside it", async () => {
      const other = { formatVersion: 1, policyAttestedProfiles: ["prod", "prod,eu"] };
      expect(await start(written(other))).toBe(UNATTESTED_BUILD);
      expect(await start(written({ ...other, policyAttestedProfiles: [] }))).toBe(UNATTESTED_BUILD);
    });
  });

  it("says in these words that the manifest is missing where the root is pinned", async () => {
    const error = await failure(
      checkBuildAtStart({
        assembled: await assembledHelp(),
        env: { AGBOSS_SIGNERS_ROOT: "x" },
        cwd: "/nonexistent-agboss-dir",
      }),
    );
    expect(error).toBeInstanceOf(BuildNotAttestedError);
    expect(error?.message).toBe(
      `[${BuildCode.ManifestMissing}] not attested: ${MANIFEST_FILE} is missing while AGBOSS_SIGNERS_ROOT is set — start the build the gate attested, or start on purpose with AGBOSS_UNATTESTED_START_REASON=<reason> (the reason is recorded)`,
    );
  });

  it("is found beside the entry, else in the working directory, else nowhere", async () => {
    const assembled = await assembledHelp();
    const built = await builtDirectory(assembled);
    const elsewhere = await mkdtemp(path.join(tmpdir(), "agboss-elsewhere-"));
    const check = (entry: string | undefined, cwd: string) =>
      checkBuildAtStart({ assembled, env: {}, entry, cwd });
    // beside the entry (its path read against the working directory)
    await expect(check(path.join(built.directory, "x.js"), elsewhere)).rejects.toThrow(
      BuildNotAttestedError,
    );
    await expect(
      check(path.relative(elsewhere, path.join(built.directory, "x.js")), elsewhere),
    ).rejects.toThrow(BuildNotAttestedError);
    // in the working directory
    await expect(check(undefined, built.directory)).rejects.toThrow(BuildNotAttestedError);
    // nowhere: starts as before
    expect(await check(path.join(elsewhere, "x.js"), elsewhere)).toBe(UNATTESTED_BUILD);
    expect(await check(undefined, elsewhere)).toBe(UNATTESTED_BUILD);
  });

  it("takes a name that is empty for none: the manifest is looked for as if it were unset, and the root as not pinned", async () => {
    const assembled = await assembledHelp();
    const built = await builtDirectory(assembled);
    const found = checkBuildAtStart({
      assembled,
      env: { AGBOSS_MANIFEST_PATH: "" },
      cwd: built.directory,
      entry: undefined,
    });
    await expect(found).rejects.toThrow(BuildNotAttestedError);
    const elsewhere = await mkdtemp(path.join(tmpdir(), "agboss-blank-"));
    expect(
      await checkBuildAtStart({
        assembled,
        env: { AGBOSS_SIGNERS_ROOT: "", AGBOSS_MANIFEST_PATH: "" },
        cwd: elsewhere,
      }),
    ).toBe(UNATTESTED_BUILD);
  });

  it("holds the active selection to a sealed list that shares a profile with it, a combination too", async () => {
    const assembled = await assembledHelp();
    const check = async (attested: string[]) => {
      const built = await builtDirectory(assembled, { attested });
      return checkBuildAtStart({
        assembled,
        env: {},
        cwd: built.directory,
        entry: path.join(built.directory, "dist", "main.js"),
      });
    };
    expect((await check(["other", "dev"])).status).toBe(BuildStatus.Attested);
    await expect(check(["x,dev"])).rejects.toThrow(
      `profile "dev" is not attested (the gate attests x,dev)`,
    );
    await expect(check(["x", "y"])).resolves.toBe(UNATTESTED_BUILD);
  });

  it("names the profiles the gate attests, or none, when the active one is not among them", async () => {
    const assembled = await assembledHelp();
    const refusal = async (attested: string[]) => {
      const built = await builtDirectory(assembled, { attested });
      const error = await failure(
        checkBuildAtStart({ assembled, env: built.pin, cwd: built.directory, entry: undefined }),
      );
      return (error as BuildNotAttestedError).problems;
    };
    expect(await refusal(["prod", "staging"])).toStrictEqual([
      {
        code: BuildCode.ProfileNotAttested,
        message: 'profile "dev" is not attested (the gate attests prod, staging)',
      },
    ]);
    expect(await refusal([])).toStrictEqual([
      {
        code: BuildCode.ProfileNotAttested,
        message: 'profile "dev" is not attested (the gate attests none)',
      },
    ]);
  });

  it("starts attested with the models the manifest sealed for the profile, and an overridden start lists its problems", async () => {
    const assembled = await assembledHelp();
    const built = await builtDirectory(assembled);
    const entry = path.join(built.directory, "dist", "main.js");
    const started = await checkBuildAtStart({
      assembled,
      env: built.pin,
      cwd: built.directory,
      entry,
    });
    expect(started.status).toBe(BuildStatus.Attested);
    const manifestPath = path.join(built.directory, MANIFEST_FILE);
    expect(started.manifestPath).toBe(manifestPath);
    expect(started.models).toStrictEqual(built.manifest.profiles.dev?.models);
    expect(Object.keys(started.models ?? {})).toEqual(["help-workflow/agent:support-agent"]);

    await writeFile(path.join(built.directory, "dist", "extra.js"), "1");
    await writeFile(path.join(built.directory, "dist", "extra2.js"), "1");
    const overridden = await checkBuildAtStart({
      assembled,
      env: { ...built.pin, [OVERRIDE_VARIABLE]: "hotfix" },
      cwd: built.directory,
      entry,
    });
    expect(overridden).toStrictEqual({
      status: BuildStatus.Overridden,
      reason: "hotfix",
      problems: ["unexpected dist/extra.js, dist/extra2.js"],
      manifestPath,
    });
  });
});

describe("the manifest a started build names (#1758)", () => {
  const overridden = { [OVERRIDE_VARIABLE]: "hotfix" };

  it("is the one it was held to, also when it starts on purpose under a profile that manifest does not attest", async () => {
    const assembled = await assembledHelp();
    const built = await builtDirectory(assembled, { attested: ["prod"] });
    const started = await checkBuildAtStart({
      assembled,
      env: { ...built.pin, ...overridden },
      cwd: built.directory,
    });
    expect(started.status).toBe(BuildStatus.Overridden);
    expect(started.manifestPath).toBe(path.join(built.directory, MANIFEST_FILE));
  });

  it("is absolute when the variable names it by a relative path", async () => {
    const assembled = await assembledHelp();
    const built = await builtDirectory(assembled);
    const started = await checkBuildAtStart({
      assembled,
      env: { ...built.pin, AGBOSS_MANIFEST_PATH: path.join("..", MANIFEST_FILE) },
      cwd: path.join(built.directory, "dist"),
      entry: "main.js",
    });
    expect(started.manifestPath).toBe(path.join(built.directory, MANIFEST_FILE));
  });

  it("is none where no manifest was found", async () => {
    const started = await checkBuildAtStart({
      assembled: await assembledHelp(),
      env: { AGBOSS_SIGNERS_ROOT: "x", ...overridden },
      cwd: "/nonexistent-agboss-dir",
    });
    expect(started.status).toBe(BuildStatus.Overridden);
    expect(started).not.toHaveProperty("manifestPath");
  });
});

describe("a start told that its parent was held to no manifest (#1758)", () => {
  /** The start in a sealed build, which every search and the variable would find. */
  const toldNone = async (pins: boolean, env: NodeJS.ProcessEnv = {}) => {
    const assembled = await assembledHelp();
    const built = await builtDirectory(assembled);
    return checkBuildAtStart({
      assembled,
      env: {
        ...(pins ? built.pin : {}),
        AGBOSS_MANIFEST_PATH: path.join(built.directory, MANIFEST_FILE),
        ...env,
      },
      cwd: built.directory,
      entry: path.join(built.directory, "dist", "main.js"),
      hasNoManifest: true,
    });
  };

  it("looks for none, and starts as its parent did", async () => {
    expect(await toldNone(false)).toBe(UNATTESTED_BUILD);
  });

  it("is refused where the signers are pinned: the word lets no build through", async () => {
    await expect(toldNone(true)).rejects.toThrow(BuildNotAttestedError);
    await expect(toldNone(true)).rejects.toThrow(`${MANIFEST_FILE} is missing`);
    expect(await toldNone(true, { [OVERRIDE_VARIABLE]: "hotfix" })).toStrictEqual({
      status: BuildStatus.Overridden,
      reason: "hotfix",
      problems: [`${MANIFEST_FILE} is missing while AGBOSS_SIGNERS_ROOT is set`],
    });
  });
});

describe("the inventory", () => {
  const directoryWith = async (files: Record<string, string>) => {
    const directory = await mkdtemp(path.join(tmpdir(), "agboss-inventory-"));
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
      await writeFile(path.join(directory, name), content);
    }
    return directory;
  };

  it("lists its keys in text order, whatever order the directory is walked in", async () => {
    const directory = await directoryWith({
      "b.js": "1",
      "a/x.js": "1",
      "a.js": "1",
      "a-b.js": "1",
      "a b.js": "1",
      "z/y/w.js": "1",
    });
    expect(Object.keys(await inventoryOf(directory))).toEqual([
      "a b.js",
      "a-b.js",
      "a.js",
      "a/x.js",
      "b.js",
      "z/y/w.js",
    ]);
  });

  it("leaves out declarations and maps by their ending only, and the build's own files", async () => {
    const directory = await directoryWith({
      "a.d.ts": "1",
      "a.d.cts": "1",
      "a.d.mts": "1",
      "a.js.map": "1",
      "a.d.ts.js": "1",
      "a.map.js": "1",
      "a.dxts": "1",
      "signers.jsonl": "1",
      [MANIFEST_FILE]: "1",
      "kept.js": "1",
    });
    expect(Object.keys(await inventoryOf(directory))).toEqual([
      "a.d.ts.js",
      "a.dxts",
      "a.map.js",
      "kept.js",
    ]);
  });

  it("refuses a link and a node_modules, naming the path", async () => {
    const linked = await directoryWith({ "dist/main.js": "1" });
    await symlink("/etc/hosts", path.join(linked, "dist", "link.js"));
    await expect(inventoryOf(linked)).rejects.toThrow(
      `[${BuildCode.SymbolicLink}] dist/link.js is a symbolic link in the output directory`,
    );
    const modules = await directoryWith({ "dist/main.js": "1", "dist/node_modules/x.js": "1" });
    await expect(inventoryOf(modules)).rejects.toThrow(
      `[${BuildCode.NodeModulesInOutput}] dist/node_modules is inside the output directory`,
    );
  });

  it("is the same only where nothing was modified, missing or unexpected", () => {
    expect(isSame({ modified: [], missing: [], unexpected: [] })).toBe(true);
    expect(isSame({ modified: ["a"], missing: [], unexpected: [] })).toBe(false);
    expect(isSame({ modified: [], missing: ["a"], unexpected: [] })).toBe(false);
    expect(isSame({ modified: [], missing: [], unexpected: ["a"] })).toBe(false);
    expect(isSame({ modified: ["a"], missing: ["b"], unexpected: [] })).toBe(false);
    expect(isSame({ modified: [], missing: ["b"], unexpected: ["c"] })).toBe(false);
    expect(isSame(differenceOf({ a: "1" }, { a: "1" }))).toBe(true);
  });
});

describe("the guard of a served snapshot", () => {
  const SLOT = "w/agent:a";
  const attested = (models?: Record<string, { modelSnapshot?: string }>) =>
    ({
      status: BuildStatus.Attested,
      buildId: "b",
      ...(models === undefined ? {} : { models }),
    }) as never;

  it("reads the model a provider names under any of its three keys, the first that holds text", () => {
    expect(servedModelOf(null)).toBeUndefined();
    expect(servedModelOf("text")).toBeUndefined();
    expect(servedModelOf({ model: "m" })).toBe("m");
    expect(servedModelOf({ model_name: "a", model: "m", modelVersion: "v" })).toBe("a");
    expect(servedModelOf({ model_name: "", model: "m" })).toBe("m");
    expect(servedModelOf({ model_name: 5, model: "", modelVersion: "v" })).toBe("v");
    expect(servedModelOf({ model_name: "", model: "" })).toBeUndefined();
  });

  it("guards nothing for an attested build that sealed no models, or none for the slot", () => {
    expect(snapshotGuardOf(attested(), SLOT)).toBeUndefined();
    expect(snapshotGuardOf(attested({}), SLOT)).toBeUndefined();
    expect(snapshotGuardOf(attested({ other: { modelSnapshot: "s" } }), SLOT)).toBeUndefined();
    expect(snapshotGuardOf(attested({ [SLOT]: { modelSnapshot: "s" } }), SLOT)).toBeTypeOf(
      "function",
    );
  });
});

describe("the build's line in the start log", () => {
  const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

  it("says nothing of an unattested start", () => {
    const sink = log();
    logBuild(sink, UNATTESTED_BUILD);
    logBuild(sink, { status: BuildStatus.Unattested });
    expect(sink.info).not.toHaveBeenCalled();
    expect(sink.warn).not.toHaveBeenCalled();
  });

  it("names an attested build by its id", () => {
    const sink = log();
    logBuild(sink, { status: BuildStatus.Attested, buildId: "abc" });
    expect(sink.info.mock.calls).toEqual([["build.attested", "build abc is attested"]]);
    expect(sink.warn).not.toHaveBeenCalled();
    const bare = log();
    logBuild(bare, { status: BuildStatus.Attested });
    expect(bare.info.mock.calls).toEqual([["build.attested", "build  is attested"]]);
  });

  it("warns of an overridden start with its reason and every problem", () => {
    const sink = log();
    logBuild(sink, { status: BuildStatus.Overridden, reason: "hotfix", problems: ["one", "two"] });
    expect(sink.warn.mock.calls).toEqual([
      ["build.unattested-start", "started UNATTESTED on purpose: hotfix — one; two"],
    ]);
    expect(sink.info).not.toHaveBeenCalled();
    const bare = log();
    logBuild(bare, { status: BuildStatus.Overridden });
    expect(bare.warn.mock.calls).toEqual([
      ["build.unattested-start", "started UNATTESTED on purpose:  — "],
    ]);
  });
});

describe("the instance's build", () => {
  it("is the one its seam names, checked no more", async () => {
    const assembled = await assembledHelp();
    const seam = { status: BuildStatus.Overridden, reason: "r" };
    expect(
      await buildOf(
        assembled,
        { processEnv: { AGBOSS_SIGNERS_ROOT: "x" } },
        {
          build: seam,
        },
      ),
    ).toBe(seam);
  });

  it("is checked against the environment the options name, and the entry its seams name", async () => {
    const assembled = await assembledHelp();
    const built = await builtDirectory(assembled);
    const entry = path.join(built.directory, "dist", "main.js");
    const env = { ...built.pin, AGBOSS_MANIFEST_PATH: path.join(built.directory, MANIFEST_FILE) };
    const started = await buildOf(assembled, { processEnv: env }, { entry });
    expect(started.status).toBe(BuildStatus.Attested);
    await expect(
      buildOf(assembled, { processEnv: { AGBOSS_SIGNERS_ROOT: "x" } }, { entry }),
    ).rejects.toThrow(BuildCode.ManifestMissing);
  });
});
