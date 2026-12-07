/**
 * #1467: the pure refusals of the trust commands, run in-process (the mutation shard `cli-trust-approvals` kills the
 * survivors of what spawned runs cannot be measured on): `signers pin`, `eval review --judge`, `eval approve --judge`,
 * `eval seed-judge`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope, type AgbossCall } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/score-traces/score.application.ts", import.meta.url)
  .pathname;
const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;

const errorOf = (call: AgbossCall) => (envelope(call) as { error: { code: string } }).error.code;

describe("agboss signers pin", () => {
  it("names the way to start when no registry exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-pin-"));
    writeFileSync(join(dir, "tsconfig.json"), "{}");

    const call = await agboss(["signers", "pin", "--json"], dir);

    expect(call.code).not.toBe(0);
    expect(errorOf(call)).toBe("eval.signing-not-initialized");
  });

  it.skipIf(!hasOpenSsh)(
    "prints the root and the checkpoint of a registry, and saves them locally",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "agboss-pin-"));
      const keys = mkdtempSync(join(tmpdir(), "agboss-pin-keys-"));
      writeFileSync(join(dir, "tsconfig.json"), "{}");
      writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
      execFileSync("ssh-keygen", [
        "-t",
        "ed25519",
        "-N",
        "",
        "-q",
        "-f",
        join(keys, "a"),
        "-C",
        "a",
      ]);
      const init = await agboss(
        ["signers", "init", "--key", join(keys, "a"), "--id", "a", "--json"],
        dir,
      );
      const genesis = (envelope(init).result as { registryGenesisHash: string })
        .registryGenesisHash;
      const home = mkdtempSync(join(tmpdir(), "agboss-pin-home-"));

      const shown = await agboss(["signers", "pin", "--json"], dir, { XDG_CONFIG_HOME: home });
      const result = envelope(shown).result as {
        registryGenesisHash: string;
        minimumSequence: number;
        minimumHead: string;
      };

      expect(shown.code).toBe(0);
      expect(result.registryGenesisHash).toBe(genesis);
      expect(result.minimumSequence).toBeGreaterThanOrEqual(0);
      expect(result.minimumHead).toMatch(/^[0-9a-f]{64}$/);
      expect(shown.stderr + shown.stdout).toContain(`AGBOSS_SIGNERS_ROOT=${genesis}`);
      expect(shown.stderr + shown.stdout).toContain(
        `AGBOSS_SIGNERS_CHECKPOINT=${String(result.minimumSequence)}:${result.minimumHead}`,
      );

      const saved = await agboss(["signers", "pin", "--save-local"], dir, {
        XDG_CONFIG_HOME: home,
      });
      expect(saved.code).toBe(0);
      expect(saved.stdout).toContain("pinned locally →");
      expect(existsSync(join(home, "agboss", "pins"))).toBe(true);
    },
  );
});

describe("the judge fixtures commands", () => {
  const common = ["--application", APPLICATION];

  it("eval review --judge needs --list", async () => {
    const call = await agboss(
      ["eval", "review", "--judge", "answer-grounded-judge", ...common, "--json"],
      process.cwd(),
    );

    expect(call.code).toBe(2);
    expect(errorOf(call)).toBe("usage.option-value");
  });

  it("eval review --judge --list shows no approved fixture and no draft of a judge that has none", async () => {
    const call = await agboss(
      ["eval", "review", "--judge", "answer-grounded-judge", "--list", ...common, "--json"],
      process.cwd(),
    );

    expect(call.code).toBe(0);
    expect(envelope(call).result).toMatchObject({
      judge: "answer-grounded-judge",
      drafts: [],
    });
  });

  it("eval review --judge of an unknown judge is a usage error", async () => {
    const call = await agboss(
      ["eval", "review", "--judge", "nobody-judge", "--list", ...common, "--json"],
      process.cwd(),
    );

    expect(call.code).toBe(2);
    expect(errorOf(call)).toBe("usage.option-value");
  });

  it("eval approve --judge needs the fixtures to approve", async () => {
    const call = await agboss(
      ["eval", "approve", "--judge", "answer-grounded-judge", ...common, "--json"],
      process.cwd(),
    );

    expect(call.code).toBe(2);
    expect(errorOf(call)).toBe("usage.missing-option");
  });

  it("eval seed-judge names the judge, and refuses one that is not a model judge of a suite", async () => {
    const bare = await agboss(["eval", "seed-judge", ...common, "--json"], process.cwd());
    const unknown = await agboss(
      ["eval", "seed-judge", "nobody-judge", ...common, "--json"],
      process.cwd(),
    );

    expect([bare.code, errorOf(bare)]).toEqual([2, "usage.missing-argument"]);
    expect([unknown.code, errorOf(unknown)]).toEqual([2, "usage.option-value"]);
  });
});
