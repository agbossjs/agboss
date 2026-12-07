/**
 * #863 PR C, decision 142: what a pull request does with the attested eval cache. The attestation is checked against the
 * BASE branch's signers registry and the external pin — never against what the branch under review brought — and a
 * cache whose attestation is absent, forged, of the wrong namespace or registry, signed by a retired or revoked key, linked,
 * or written by the pull request itself, is not trusted: nothing of it is read. A file the attestation does not list, or one
 * changed after it, is not read either: its raw bytes are held to the signed digest before they are parsed.
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CliApplication } from "../../src/cli/cli-application.js";
import {
  cacheAttestationPayloadOf,
  cacheBodyOf,
  cacheDigestOf,
  EVAL_CACHE_ATTESTATION_FILE,
  EVAL_CACHE_ATTESTATION_NAMESPACE,
  JudgeGateTrigger,
  registryRecordHash,
  replayEntryOf,
  replayManifestOf,
  sha256Hex,
  SignerRole,
  type EvalCacheAttestationFile,
} from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { attestedCacheOf } from "../../src/eval/cache-attestation.js";
import {
  attestationOf,
  digestsOfCache,
  writeAttestation,
} from "../../src/eval/cache-attestation-files.js";
import { gatedReplayTtlOf, runReplayTtlOf } from "../../src/eval/replay-cli.js";
import { ttlOf as jgTtlOf } from "../../src/eval/judge-gate-cli.js";
import { replayStoreOf } from "../../src/eval/replay-store.js";
import { storeOf } from "../../src/eval/judge-gate-store.js";
import {
  TestRegistry,
  softwareSigner,
  type TestSigner,
} from "../../../agboss/tests/trust/support.js";

const ABSENT = { isAttested: false, file: undefined, problem: undefined, isReadOnly: true };
const HEX = "0123456789abcdef".repeat(2);
const FILES = {
  step: `replay-step-${HEX}.json`,
  run: `replay-run-${HEX}.json`,
  judge: `replay-judge-${HEX}.json`,
  gate: `judge-gate-${HEX}.json`,
};
const BYTES = (name: string): string => `{"file":"${name}"}\n`;

const approver = softwareSigner("approver");
const attester = softwareSigner("ci");

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

/** What an operator pins outside the repository. */
const pinOf = (registry: TestRegistry): NodeJS.ProcessEnv => {
  const last = registry.records.at(-1);
  if (last === undefined) throw new Error("a registry has a first record");
  return {
    AGBOSS_SIGNERS_ROOT: registry.genesisHash,
    AGBOSS_SIGNERS_CHECKPOINT: `${String(registry.records.length - 1)}:${registryRecordHash(last)}`,
  };
};

interface World {
  readonly root: string;
  readonly cache: string;
  readonly registry: TestRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly context: (values?: OptionValues, env?: NodeJS.ProcessEnv) => CommandContext;
  /** The attester's attestation of what the cache holds now. */
  readonly sign: (over?: {
    readonly by?: TestSigner;
    readonly namespace?: string;
    readonly genesis?: string;
    readonly sequence?: number;
  }) => EvalCacheAttestationFile;
}

/** A project whose `base` branch holds the registry and whose checked out `pr` branch holds a cache of four files. */
function world(then?: (registry: TestRegistry) => void): World {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-cache-attestation-")));
  const registry = new TestRegistry(approver);
  registry.add(approver, attester, SignerRole.Attester);
  then?.(registry);
  git(root, "init", "-q", "-b", "base");
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, "signers.jsonl"), registry.text);
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "pr");
  const cache = join(root, ".agboss", "eval-cache");
  mkdirSync(cache, { recursive: true });
  for (const name of Object.values(FILES)) writeFileSync(join(cache, name), BYTES(name));
  const env = pinOf(registry);
  const context = (
    values: OptionValues = { base: "base" },
    over: NodeJS.ProcessEnv = env,
  ): CommandContext => ({
    command: "eval run",
    values,
    positionals: [],
    json: false,
    io: {
      stdout: { write: () => true },
      stderr: { write: () => true },
      env: over,
      cwd: root,
    },
    say: () => undefined,
    warn: () => undefined,
  });
  const sign: World["sign"] = (over = {}) => {
    const by = over.by ?? attester;
    const genesis = over.genesis ?? registry.genesisHash;
    const sequence = over.sequence ?? 1;
    const body = cacheBodyOf(digestsOfCache(cache), "2026-12-05T10:00:00.000Z", "abc");
    return {
      ...body,
      attestation: {
        signer: by.key.fingerprint,
        registryGenesisHash: genesis,
        registrySequence: sequence,
        signature: by.sign(
          cacheAttestationPayloadOf(cacheDigestOf(body), genesis, sequence),
          over.namespace ?? EVAL_CACHE_ATTESTATION_NAMESPACE,
        ),
      },
    };
  };
  return { root, cache, registry, env, context, sign };
}

describe("a cache an attester signed", () => {
  it("counts for a pull request, against the base branch's registry and the external pin", () => {
    const w = world();
    const file = w.sign();
    writeAttestation(w.cache, file);

    const attested = attestedCacheOf(w.context(), w.root);

    expect(attested).toStrictEqual({ ...ABSENT, isAttested: true, file });
  });

  it("is read through the store only as far as it lists: every listed file, by its raw bytes", () => {
    const w = world();
    const file = w.sign();
    writeAttestation(w.cache, file);

    const store = replayStoreOf(w.root, file);

    expect(store.read(FILES.run)).toStrictEqual({ file: FILES.run });
    expect(store.read(FILES.judge)).toStrictEqual({ file: FILES.judge });
    expect(storeOf(w.root, 1000, file).read(FILES.gate)).toStrictEqual({ file: FILES.gate });
  });

  it("is never written by a pull request: the store is read-only", () => {
    const w = world();
    const file = w.sign();
    writeAttestation(w.cache, file);
    const before = readdirSync(w.cache);

    const entry = replayEntryOf(
      {
        kind: "run",
        suite: "s",
        caseName: "c",
        caseIdentity: "c".repeat(64),
        judge: null,
        artifacts: null,
        node: null,
        stepInputDigest: null,
        runIndex: 1,
        variantIndex: null,
        visitNumber: 1,
        copyNumber: null,
        itemIndex: null,
        quorumGroup: null,
        profile: null,
        clockEpoch: null,
        chaos: null,
        manifest: "a".repeat(64),
      },
      replayManifestOf({ core: "a".repeat(64) }),
      { v: 1 },
      new Date(),
    );
    replayStoreOf(w.root, file).write(`replay-run-${"f".repeat(32)}.json`, entry);
    storeOf(w.root, 1000, file).write(`judge-gate-${"f".repeat(32)}.json`, { any: 1 });

    expect(readdirSync(w.cache)).toStrictEqual(before);
  });

  it("is not read when no one signed it, and the store of a cache nobody signed reads and writes as before", () => {
    const w = world();

    expect(attestedCacheOf(w.context(), w.root)).toStrictEqual(ABSENT);
    expect(replayStoreOf(w.root).read(FILES.run)).toStrictEqual({ file: FILES.run });
  });

  it("is not attested for a project with no cache at all", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-cache-attestation-")));

    expect(attestedCacheOf(world().context({ base: "base" }), root)).toStrictEqual(ABSENT);
  });
});

describe("a pull request's replay window is the base branch's policy, at most a day", () => {
  const HOUR = 3_600_000;
  const withPolicy = (w: World, text: string, onPr?: string): void => {
    git(w.root, "checkout", "-q", "base");
    writeFileSync(join(w.root, "gates.yaml"), text);
    git(w.root, "add", ".");
    git(w.root, "commit", "-q", "-m", "policy");
    git(w.root, "checkout", "-q", "pr");
    if (onPr !== undefined) writeFileSync(join(w.root, "gates.yaml"), onPr);
  };
  const ttlOf = (w: World): number =>
    runReplayTtlOf(
      w.context({ base: "base", "replay-unchanged": true }),
      w.root,
      JudgeGateTrigger.PullRequest,
      { isAttested: true, file: undefined, problem: undefined, isReadOnly: true },
    );

  it("is the base's line, whatever the pull request's own gates.yaml says", () => {
    const w = world();
    withPolicy(w, "eval: { replayCacheTtl: 2h }\n", "eval: { replayCacheTtl: 90d }\n");

    expect(ttlOf(w)).toBe(2 * HOUR);
  });

  it("is capped at a day, and is a day where the base says nothing or the pull request brings the only line", () => {
    const long = world();
    withPolicy(long, "eval: { replayCacheTtl: 90d }\n");
    expect(ttlOf(long)).toBe(24 * HOUR);
    const silent = world();
    writeFileSync(join(silent.root, "gates.yaml"), "eval: { replayCacheTtl: 90d }\n");
    expect(ttlOf(silent)).toBe(24 * HOUR);
  });

  const gatedTtl = (w: World, planned: number | undefined): number =>
    gatedReplayTtlOf(
      w.context({ base: "base", project: w.root }),
      asFixture<CliApplication>({ path: { file: join(w.root, "app.ts"), shown: "app.ts" } }),
      { trigger: JudgeGateTrigger.PullRequest, replayTtlMs: planned },
      { isAttested: true, file: undefined, problem: undefined, isReadOnly: true },
    );

  it("on the gate's path too: the plan the pull request's tree wrote is ignored, the base's policy stands", () => {
    const w = world();
    withPolicy(
      w,
      "gates:\n  pull-request:\n    eval: { replayCacheTtl: 2h }\n",
      "gates:\n  pull-request:\n    eval: { replayCacheTtl: 90d }\n",
    );

    expect(gatedTtl(w, 90 * 24 * HOUR)).toBe(2 * HOUR);
    expect(gatedTtl(w, undefined)).toBe(2 * HOUR);
  });

  it("takes the stricter of the base's lines, and a base's replayCache: false is no replay", () => {
    const strict = world();
    withPolicy(
      strict,
      "eval: { replayCacheTtl: 6h }\ngates:\n  pull-request:\n    eval: { replayCacheTtl: 1h }\n",
    );
    expect(gatedTtl(strict, 24 * HOUR)).toBe(HOUR);
    const other = world();
    withPolicy(
      other,
      "eval: { replayCacheTtl: 1h }\ngates:\n  pull-request:\n    eval: { replayCacheTtl: 6h }\n",
    );
    expect(gatedTtl(other, 24 * HOUR)).toBe(HOUR);
    const off = world();
    withPolicy(
      off,
      "gates:\n  pull-request:\n    eval: { replayCache: false }\n",
      "gates:\n  pull-request:\n    eval: { replayCacheTtl: 90d }\n",
    );
    expect(gatedTtl(off, 24 * HOUR)).toBe(0);
    const capped = world();
    withPolicy(capped, "gates:\n  pull-request:\n    eval: { replayCacheTtl: 90d }\n");
    expect(gatedTtl(capped, 90 * 24 * HOUR)).toBe(24 * HOUR);
  });

  it("is the Judge Gate's too: the base's judgeGateTtl, a day at most", () => {
    const w = world();
    withPolicy(w, "eval: { judgeGateTtl: 90d }\n", "eval: { judgeGateTtl: 0 }\n");

    expect(jgTtlOf(w.context({ base: "base" }), w.root, JudgeGateTrigger.PullRequest, true)).toBe(
      24 * HOUR,
    );
    const short = world();
    withPolicy(short, "eval: { judgeGateTtl: 1h }\n", "eval: { judgeGateTtl: 90d }\n");
    expect(
      jgTtlOf(short.context({ base: "base" }), short.root, JudgeGateTrigger.PullRequest, true),
    ).toBe(HOUR);
  });
});

describe("a pull request never writes the cache", () => {
  it("without an attestation either: the store is read-only", () => {
    const w = world();
    const before = readdirSync(w.cache);
    const entry = replayEntryOf(
      {
        kind: "run",
        suite: "s",
        caseName: "c",
        caseIdentity: "c".repeat(64),
        judge: null,
        artifacts: null,
        node: null,
        stepInputDigest: null,
        runIndex: 1,
        variantIndex: null,
        visitNumber: 1,
        copyNumber: null,
        itemIndex: null,
        quorumGroup: null,
        profile: null,
        clockEpoch: null,
        chaos: null,
        manifest: "a".repeat(64),
      },
      replayManifestOf({ core: "a".repeat(64) }),
      { v: 1 },
      new Date(),
    );

    replayStoreOf(w.root, undefined, true).write(`replay-run-${"e".repeat(32)}.json`, entry);
    storeOf(w.root, 1000, undefined, true).write(`judge-gate-${"e".repeat(32)}.json`, { a: 1 });

    expect(readdirSync(w.cache)).toStrictEqual(before);
  });
});

describe("a file the attestation does not vouch for is not read", () => {
  it("a file changed after the attestation: its bytes are not the signed digest", () => {
    const w = world();
    const file = w.sign();
    writeAttestation(w.cache, file);
    writeFileSync(join(w.cache, FILES.run), `{"file":"poisoned"}\n`);

    expect(replayStoreOf(w.root, file).read(FILES.run)).toBeUndefined();
    expect(storeOf(w.root, 1000, file).read(FILES.run)).toBeUndefined();
    expect(replayStoreOf(w.root, file).read(FILES.judge)).toStrictEqual({ file: FILES.judge });
  });

  it("a file added after the attestation: it is not listed", () => {
    const w = world();
    const file = w.sign();
    writeAttestation(w.cache, file);
    const planted = `replay-run-${"1".repeat(32)}.json`;
    writeFileSync(join(w.cache, planted), "{}\n");
    const plantedGate = `judge-gate-${"1".repeat(32)}.json`;
    writeFileSync(join(w.cache, plantedGate), "{}\n");

    expect(replayStoreOf(w.root, file).read(planted)).toBeUndefined();
    expect(storeOf(w.root, 1000, file).read(plantedGate)).toBeUndefined();
  });

  it("a listed file that is gone, or has become a link, is no entry", () => {
    const w = world();
    const file = w.sign();
    writeAttestation(w.cache, file);
    unlinkSync(join(w.cache, FILES.run));
    unlinkSync(join(w.cache, FILES.step));
    writeFileSync(join(w.root, "elsewhere.json"), BYTES(FILES.step));
    symlinkSync(join(w.root, "elsewhere.json"), join(w.cache, FILES.step));

    expect(replayStoreOf(w.root, file).read(FILES.run)).toBeUndefined();
    expect(replayStoreOf(w.root, file).read(FILES.step)).toBeUndefined();
  });

  it("the manifests of the last recording are not listed, so a pull request reads none of them", () => {
    const w = world();
    const file = w.sign();
    writeAttestation(w.cache, file);
    const last = `replay-last-run-${"2".repeat(32)}.json`;
    writeFileSync(join(w.cache, last), "{}\n");

    expect(replayStoreOf(w.root, file).read(last)).toBeUndefined();
  });

  it("lists only flat regular files of the cache: never a link, a folder, a temporary file or the attestation", () => {
    const w = world();
    writeFileSync(join(w.root, "elsewhere.json"), "{}\n");
    symlinkSync(join(w.root, "elsewhere.json"), join(w.cache, `replay-run-${"3".repeat(32)}.json`));
    mkdirSync(join(w.cache, `replay-run-${"4".repeat(32)}.json`));
    writeFileSync(join(w.cache, `.replay-run-${HEX}.json.abc123.tmp`), "{}\n");
    writeFileSync(join(w.cache, "notes.txt"), "x");
    writeAttestation(w.cache, w.sign());

    expect(Object.keys(digestsOfCache(w.cache))).toStrictEqual(
      [FILES.gate, FILES.judge, FILES.run, FILES.step].sort(),
    );
    expect(digestsOfCache(w.cache)[FILES.run]).toBe(sha256Hex(BYTES(FILES.run)));
  });
});

describe("a cache whose attestation does not count is not trusted", () => {
  const refusedWith = (
    w: World,
    why: string,
    values?: OptionValues,
    env?: NodeJS.ProcessEnv,
  ): void => {
    const attested = attestedCacheOf(w.context(values, env), w.root);
    expect(attested).toStrictEqual({ ...ABSENT, problem: why });
  };

  it("a forged signature: a key no one registered signs it", () => {
    const w = world();
    writeAttestation(w.cache, w.sign({ by: softwareSigner("attacker") }));

    refusedWith(w, "the attestation is signed by a key no registered signer holds");
  });

  it("a signature in the namespace of another thing", () => {
    const w = world();
    writeAttestation(w.cache, w.sign({ namespace: "agboss.build-attestation.v1" }));

    refusedWith(w, "the attestation's signature does not verify");
  });

  it("another registry's genesis", () => {
    const w = world();
    writeAttestation(w.cache, w.sign({ genesis: "9".repeat(64) }));

    refusedWith(w, "the attestation is bound to another registry");
  });

  it("an attester that is revoked in the base branch's registry", () => {
    const w = world((registry) =>
      registry.append(approver, {
        op: "revoke",
        signer: { id: "ci", publicKey: attester.line, role: SignerRole.Attester, kind: "ssh-key" },
        timestamp: "2026-01-03T00:00:00Z",
        ledgerCutoffDigest: "0".repeat(64),
      }),
    );
    writeAttestation(w.cache, w.sign());

    refusedWith(w, "ci's key is revoked");
  });

  it("an approver's signature: only an attester attests a cache", () => {
    const w = world();
    writeAttestation(w.cache, w.sign({ by: approver, sequence: 0 }));

    refusedWith(w, "approver is not an attester");
  });

  it("an attestation the pull request wrote itself with a registry of its own", () => {
    const w = world();
    const attacker = softwareSigner("attacker");
    const forged = new TestRegistry(attacker);
    forged.add(attacker, attacker, SignerRole.Attester);
    writeFileSync(join(w.root, "signers.jsonl"), forged.text);
    writeAttestation(w.cache, w.sign({ by: attacker, genesis: forged.genesisHash }));

    refusedWith(w, "the attestation is bound to another registry");
  });

  it("a registry the pin does not recognise: the base branch's registry is held to the external pin", () => {
    const w = world();
    writeAttestation(w.cache, w.sign());

    refusedWith(w, "the signers registry does not verify", undefined, {
      AGBOSS_SIGNERS_ROOT: "8".repeat(64),
    });
  });

  it("a pull request that names no base branch, or one whose base has no registry", () => {
    const w = world();
    writeAttestation(w.cache, w.sign());

    refusedWith(
      w,
      "no --base <ref>: an attestation is checked against the base branch's registry",
      {},
    );
    git(w.root, "checkout", "-q", "--orphan", "empty");
    git(w.root, "rm", "-rfq", ".");
    git(w.root, "commit", "-q", "--allow-empty", "-m", "empty");
    refusedWith(w, "the base branch has no signers registry (signers.jsonl)", { base: "empty" });
  });

  it("an attestation that is a link: it is never followed", () => {
    const w = world();
    const real = join(w.root, "attestation-elsewhere.json");
    writeAttestation(w.cache, w.sign());
    writeFileSync(real, JSON.stringify(w.sign()));
    unlinkSync(join(w.cache, EVAL_CACHE_ATTESTATION_FILE));
    symlinkSync(real, join(w.cache, EVAL_CACHE_ATTESTATION_FILE));

    refusedWith(w, "cache-attestation.json is a link");
    expect(attestationOf(w.cache)).toStrictEqual({
      kind: "unusable",
      why: "cache-attestation.json is a link",
    });
  });

  it("an attestation that is a folder, too large, not JSON or not an attestation", () => {
    const w = world();
    const at = join(w.cache, EVAL_CACHE_ATTESTATION_FILE);
    mkdirSync(at);
    expect(attestationOf(w.cache)).toStrictEqual({
      kind: "unusable",
      why: "cache-attestation.json is not a file",
    });
    unlinkSyncOfFolder(at);
    writeFileSync(at, "not json");
    expect(attestationOf(w.cache)).toStrictEqual({
      kind: "unusable",
      why: "cache-attestation.json is not JSON",
    });
    writeFileSync(at, JSON.stringify({ schema: 1 }));
    expect(attestationOf(w.cache)).toStrictEqual({
      kind: "unusable",
      why: "cache-attestation.json is not an attestation",
    });
    refusedWith(w, "cache-attestation.json is not an attestation");
  });

  it("a cache that git tracks: nothing of it is trusted, the attestation included", () => {
    const w = world();
    writeAttestation(w.cache, w.sign());
    git(w.root, "add", "-f", ".agboss");

    const attested = attestedCacheOf(w.context(), w.root);

    expect(attested.isAttested).toBe(false);
    expect(attested.problem).toBe("the attestation could not be checked");
  });

  it("a base that names no commit is the person's mistake, said as one", () => {
    const w = world();
    writeAttestation(w.cache, w.sign());

    expect(() => attestedCacheOf(w.context({ base: "no-such-branch" }), w.root)).toThrow(
      /no commit "no-such-branch"/u,
    );
  });
});

const unlinkSyncOfFolder = (path: string): void => {
  execFileSync("rmdir", [path]);
};
