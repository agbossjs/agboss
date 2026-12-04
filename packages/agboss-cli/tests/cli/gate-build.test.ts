/**
 * #1461 (ADR-0042, decision 106) — `agboss gate run` builds and attests: the manifest of the profiles the trigger
 * attests, sealing the union of every trigger's `attest:`, signed by CI's own attester key with real `ssh-keygen`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { recordedRegistry, writeRecordedLockfile } from "../supply-chain/recorded.js";
import { agboss, envelope, fixture } from "./agboss.js";

const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const DESK = fixture("test-workflow/test.workflow.ts");

const POLICY = `signing:
  mode: ssh-key
build:
  command: "true"
  outputDirectory: dist
gates:
  pull-request: {}
  protected: { attest: [] }
  release: { attest: [] }
`;

/** A project with a built `dist/`, a registry of one approver and (when asked) one attester. */
async function project(withAttester: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "agboss-gate-build-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "desk", agboss: {} }));
  symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "main.js"), "export const main = 1;\n");
  writeFileSync(join(dir, "gates.yaml"), POLICY);
  writeRecordedLockfile(dir);
  const key = (name: string): string => {
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", join(dir, name)], {
      stdio: "pipe",
    });
    return join(dir, name);
  };
  const alice = key("alice");
  const ci = key("ci");
  expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(0);
  if (withAttester)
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
  return { dir, ci, alice };
}

const run = (dir: string, trigger: string, ...more: string[]) =>
  agboss(
    ["gate", "run", trigger, "--application", DESK, "--project", dir, "--json", ...more],
    dir,
    {},
    false,
    {
      supplyChain: recordedRegistry(),
    },
  );

describe.skipIf(!hasOpenSsh)("gate run builds and attests", () => {
  it("builds the manifest of the profiles the trigger attests and signs it with the attester's key", async () => {
    const { dir, ci } = await project(true);
    const call = await run(dir, "protected", "--attest-key", ci);
    expect(call.code, call.stdout + call.stderr).toBe(0);
    const stages = (envelope(call).result as { stages: { stage: string }[] }).stages;
    expect(stages.map((one) => one.stage)).toEqual([
      "supply-chain",
      "language",
      "gate",
      "build",
      "attest",
    ]);
    const manifest = JSON.parse(
      readFileSync(join(dir, "dist", "agboss.manifest.json"), "utf8"),
    ) as {
      policyAttestedProfiles: string[];
      profiles: Record<string, unknown>;
      attestation: { signer: string; registrySequence: number };
    };
    expect(manifest.policyAttestedProfiles).toEqual([]);
    expect(Object.keys(manifest.profiles)).toEqual(["dev"]);
    expect(manifest.attestation.registrySequence).toBe(1);
    expect(existsSync(join(dir, "dist", "signers.jsonl"))).toBe(true);
  }, 180_000);

  it("the key comes from AGBOSS_ATTESTER_KEY_PATH too, and none is exit 2", async () => {
    const { dir, ci } = await project(true);
    const none = await run(dir, "protected");
    expect(none.code).toBe(2);
    expect(envelope(none)).toMatchObject({ error: { code: "usage.option-missing" } });
    const call = await agboss(
      ["gate", "run", "protected", "--application", DESK, "--project", dir, "--json"],
      dir,
      { AGBOSS_ATTESTER_KEY_PATH: ci },
      false,
      { supplyChain: recordedRegistry() },
    );
    expect(call.code, call.stdout + call.stderr).toBe(0);
  }, 180_000);

  it("a key the registry does not hold as an attester is refused, exit 7, at the attest stage", async () => {
    const { dir, ci, alice } = await project(false);
    for (const key of [ci, alice]) {
      const call = await run(dir, "protected", "--attest-key", key);
      expect(call.code).toBe(7);
      expect(envelope(call)).toMatchObject({ error: { code: "gate.attest-signer" } });
    }
  }, 180_000);

  it("a trigger that attests nothing writes no attestation: the pull request builds nothing", async () => {
    const { dir } = await project(true);
    const call = await run(dir, "pull-request");
    expect(call.code, call.stdout + call.stderr).toBe(0);
    expect((envelope(call).result as { stages: unknown[] }).stages).toHaveLength(2);
    expect(existsSync(join(dir, "dist", "agboss.manifest.json"))).toBe(false);
  }, 180_000);
});
