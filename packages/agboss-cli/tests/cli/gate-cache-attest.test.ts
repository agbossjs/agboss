/**
 * #863 PR C, decision 142: at the end of `gate run protected` the attester's key signs the digests of what the eval stage
 * left in `.agboss/eval-cache/`, so a pull request may replay it. With real `ssh-keygen`: the file is written, a pull
 * request checks it against the base branch's registry, and every case that has nothing to attest — no key, no registry,
 * no cache — says nothing and writes nothing.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EVAL_CACHE_ATTESTATION_FILE, sha256Hex } from "@agboss/core/internal";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { cacheAttestStage } from "../../src/cli/gate-cache-attest.js";
import { replayEntryOf, replayManifestOf } from "@agboss/core/internal";
import { replayStoreOf } from "../../src/eval/replay-store.js";
import { attestedCacheOf, writeCacheAttestation } from "../../src/eval/cache-attestation.js";
import { attestationOf, digestsOfCache } from "../../src/eval/cache-attestation-files.js";
import { vouchedOf } from "../../src/eval/vouched-cache.js";
import { agboss } from "./agboss.js";

const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
const APPLICATION = new URL("../fixtures/cli/gate-eval/gate-eval.application.ts", import.meta.url)
  .pathname;
const NAME = `replay-run-${"0123456789abcdef".repeat(2)}.json`;
const NOW = new Date("2026-12-05T10:00:00.000Z");

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

const contextOf = (
  dir: string,
  values: CommandContext["values"],
  env: NodeJS.ProcessEnv = {},
): CommandContext => ({
  command: "gate run",
  values: { application: APPLICATION, project: dir, ...values },
  positionals: [],
  json: false,
  io: { stdout: { write: () => true }, stderr: { write: () => true }, env, cwd: dir },
  say: () => undefined,
  warn: () => undefined,
});

/** A git project on its base branch: a registry of one approver and, when asked, one attester; a cache of one file. */
async function project(options: { attester: boolean; cache?: boolean; registry?: boolean }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agboss-cache-attest-")));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "desk", agboss: {} }));
  writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
  const key = (name: string): string => {
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", join(dir, name)], {
      stdio: "pipe",
    });
    return join(dir, name);
  };
  const alice = key("alice");
  const ci = key("ci");
  if (options.registry !== false) {
    const init = await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir);
    expect(init.code, init.stdout + init.stderr).toBe(0);
    if (options.attester)
      expect(
        (
          await agboss(
            [
              "signers",
              "add",
              "--key",
              alice,
              "--new-key",
              `${ci}.pub`,
              "--id",
              "ci",
              "--role",
              "attester",
            ],
            dir,
          )
        ).code,
      ).toBe(0);
  }
  writeFileSync(join(dir, ".gitignore"), "alice*\nci*\n.agboss/\n");
  git(dir, "init", "-q");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  if (options.cache !== false) {
    mkdirSync(join(dir, ".agboss", "eval-cache"), { recursive: true });
    writeFileSync(join(dir, ".agboss", "eval-cache", NAME), '{"measured":true}\n');
    // what this run's replay session wrote or verified
    vouchedOf(dir).set(NAME, sha256Hex('{"measured":true}\n'));
  }
  return { dir, ci, alice, cache: join(dir, ".agboss", "eval-cache") };
}

describe.skipIf(!hasOpenSsh)("the protected gate attests the cache its eval stage left", () => {
  it("lists only what this run vouched for: a planted file, or a stale one the run did not verify, is left out", async () => {
    const { dir, ci, cache } = await project({ attester: true });
    const planted = `replay-run-${"a".repeat(32)}.json`;
    const stale = `replay-judge-${"b".repeat(32)}.json`;
    writeFileSync(join(cache, planted), '{"planted":true}\n');
    writeFileSync(join(cache, stale), '{"manifest":"old"}\n');

    writeCacheAttestation(contextOf(dir, { "attest-key": ci }), dir, NOW);

    const found = attestationOf(cache);
    expect(found.kind === "found" && Object.keys(found.file.entries)).toStrictEqual([NAME]);
  }, 60_000);

  it("signs the digest taken when the store wrote the file, never one read back: a file replaced since is not what is signed", async () => {
    const { dir, ci, cache } = await project({ attester: true, cache: false });
    vouchedOf(dir).clear();
    const store = replayStoreOf(dir);
    const name = `replay-run-${"c".repeat(32)}.json`;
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
    store.write(name, entry);
    const written = readFileSync(join(cache, name), "utf8");
    writeFileSync(join(cache, name), '{"replaced":true}\n');

    writeCacheAttestation(contextOf(dir, { "attest-key": ci }), dir, NOW);

    const found = attestationOf(cache);
    expect(found.kind === "found" && found.file.entries).toStrictEqual({
      [name]: sha256Hex(written),
    });
    expect(sha256Hex(written)).not.toBe(sha256Hex('{"replaced":true}\n'));
  }, 60_000);

  it("never vouches for a hit it read: only what this process wrote", async () => {
    const { dir, cache } = await project({ attester: true, cache: false });
    vouchedOf(dir).clear();
    mkdirSync(cache, { recursive: true });
    const name = `replay-run-${"d".repeat(32)}.json`;
    writeFileSync(join(cache, name), '{"planted":true}\n');

    replayStoreOf(dir).read(name);

    expect(vouchedOf(dir).size).toBe(0);
  }, 60_000);

  it("attests nothing when the run vouched for nothing", async () => {
    const { dir, ci, cache } = await project({ attester: true });
    vouchedOf(dir).clear();

    expect(writeCacheAttestation(contextOf(dir, { "attest-key": ci }), dir, NOW)).toBe("skipped");
    expect(existsSync(join(cache, EVAL_CACHE_ATTESTATION_FILE))).toBe(false);
  }, 60_000);

  it("signs the digests of the cache with the attester's key; a pull request checks it against the base branch", async () => {
    const { dir, ci, cache } = await project({ attester: true });

    const wrote = writeCacheAttestation(contextOf(dir, { "attest-key": ci }), dir, NOW);

    expect(wrote).toBe("written");
    const found = attestationOf(cache);
    expect(found.kind).toBe("found");
    if (found.kind !== "found") return;
    expect(found.file.entries).toStrictEqual(digestsOfCache(cache));
    expect(found.file.attestedAt).toBe(NOW.toISOString());
    expect(found.file.commitHash).toBe(git(dir, "rev-parse", "HEAD").trim());
    expect(found.file.attestation.registrySequence).toBe(1);
    expect(readFileSync(join(cache, EVAL_CACHE_ATTESTATION_FILE), "utf8").endsWith("\n")).toBe(
      true,
    );
    const attested = attestedCacheOf(contextOf(dir, { base: "HEAD" }), dir);
    expect(attested).toMatchObject({ isAttested: true, problem: undefined });
  }, 60_000);

  it("takes the key from AGBOSS_ATTESTER_KEY_PATH too", async () => {
    const { dir, ci, cache } = await project({ attester: true });

    const wrote = writeCacheAttestation(
      contextOf(dir, {}, { AGBOSS_ATTESTER_KEY_PATH: ci }),
      dir,
      NOW,
    );

    expect(wrote).toBe("written");
    expect(existsSync(join(cache, EVAL_CACHE_ATTESTATION_FILE))).toBe(true);
  }, 60_000);

  it("writes the same cache again as the cache grows: the attestation is made again, whole", async () => {
    const { dir, ci, cache } = await project({ attester: true });
    writeCacheAttestation(contextOf(dir, { "attest-key": ci }), dir, NOW);
    writeFileSync(join(cache, `judge-gate-${"1".repeat(32)}.json`), "{}\n");
    vouchedOf(dir).set(`judge-gate-${"1".repeat(32)}.json`, sha256Hex("{}\n"));

    writeCacheAttestation(contextOf(dir, { "attest-key": ci }), dir, NOW);

    const found = attestationOf(cache);
    expect(found.kind === "found" && Object.keys(found.file.entries)).toHaveLength(2);
  }, 60_000);

  it("has nothing to attest without a key, without a registry, without a cache folder or with an empty one", async () => {
    const keyless = await project({ attester: true });
    expect(writeCacheAttestation(contextOf(keyless.dir, {}), keyless.dir, NOW)).toBe("skipped");
    const bare = await project({ attester: false, registry: false });
    expect(
      writeCacheAttestation(contextOf(bare.dir, { "attest-key": bare.ci }), bare.dir, NOW),
    ).toBe("skipped");
    const none = await project({ attester: true, cache: false });
    expect(
      writeCacheAttestation(contextOf(none.dir, { "attest-key": none.ci }), none.dir, NOW),
    ).toBe("skipped");
    mkdirSync(join(none.dir, ".agboss", "eval-cache"), { recursive: true });
    writeFileSync(join(none.dir, ".agboss", "eval-cache", "notes.txt"), "x");
    expect(
      writeCacheAttestation(contextOf(none.dir, { "attest-key": none.ci }), none.dir, NOW),
    ).toBe("skipped");
    for (const one of [keyless, bare, none])
      expect(existsSync(join(one.dir, ".agboss", "eval-cache", EVAL_CACHE_ATTESTATION_FILE))).toBe(
        false,
      );
  }, 60_000);

  it("refuses a key the registry does not hold as an attester: exit 7, and nothing is written", async () => {
    const { dir, alice, cache } = await project({ attester: false });

    const stage = cacheAttestStage(contextOf(dir, { "attest-key": alice }), NOW);

    expect(stage?.stage).toMatchObject({ stage: "cache-attest", status: "failed", exitCode: 7 });
    expect(stage?.stop?.failure).toBeInstanceOf(CliError);
    expect(stage?.stop?.failure).toMatchObject({ code: "gate.attest-signer" });
    expect(existsSync(join(cache, EVAL_CACHE_ATTESTATION_FILE))).toBe(false);
  }, 60_000);

  it("is a passed stage when it signs, and no stage when there is nothing to sign", async () => {
    const { dir, ci } = await project({ attester: true });

    expect(cacheAttestStage(contextOf(dir, {}), NOW)).toBeUndefined();
    expect(cacheAttestStage(contextOf(dir, { "attest-key": ci }), NOW)).toStrictEqual({
      stage: { stage: "cache-attest", status: "passed", exitCode: 0 },
    });
  }, 60_000);

  it("never writes through a link that stands in the attestation's place", async () => {
    const { dir, ci, cache } = await project({ attester: true });
    writeFileSync(join(dir, "elsewhere.json"), "keep");
    execFileSync("ln", [
      "-s",
      join(dir, "elsewhere.json"),
      join(cache, EVAL_CACHE_ATTESTATION_FILE),
    ]);

    const stage = cacheAttestStage(contextOf(dir, { "attest-key": ci }), NOW);

    expect(stage?.stage).toMatchObject({ stage: "cache-attest", status: "failed", exitCode: 7 });
    expect(stage?.stop?.failure).toMatchObject({ code: "gate.cache-attest-link" });
    expect(readFileSync(join(dir, "elsewhere.json"), "utf8")).toBe("keep");
  }, 60_000);
});
