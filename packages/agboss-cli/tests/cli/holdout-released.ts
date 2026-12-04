import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { HIDDEN_CASES } from "../fixtures/cli/holdout/holdout-set.js";
import { agboss, envelope } from "./agboss.js";

/** The holdout fixture a seam test and the hidden run's test share (#1468): a project, real ssh-keygen keys, a published hidden set. */
export const APPLICATION = new URL(
  "../fixtures/cli/holdout/holdout.application.ts",
  import.meta.url,
).pathname;
export const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
export const SUITE = "lookup-agent-eval-suite";

/** A published set of the fixture's hidden cases, a project and the environment of a protected release. */
export async function released(): Promise<{
  readonly dir: string;
  readonly context: (values?: Record<string, string>, over?: NodeJS.ProcessEnv) => CommandContext;
  readonly store: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), "agboss-holdout-seam-"));
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
  const keys = mkdtempSync(join(tmpdir(), "agboss-holdout-seam-keys-"));
  const key = (name: string): string => {
    execFileSync(
      "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-q", "-f", join(keys, name), "-C", name],
      { stdio: "pipe" },
    );
    return join(keys, name);
  };
  const [alice, bob, ci] = [key("alice"), key("bob"), key("ci")];
  const store = mkdtempSync(join(tmpdir(), "agboss-holdout-seam-store-"));
  const cases = join(keys, "cases.jsonl");
  writeFileSync(cases, `${HIDDEN_CASES.map((one) => JSON.stringify(one)).join("\n")}\n`);
  await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir);
  await agboss(
    [
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${bob}.pub`,
      "--id",
      "bob",
      "--role",
      "custodian",
    ],
    dir,
  );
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
  );
  const published = await agboss(
    [
      "holdout",
      "rotate",
      "--suite",
      SUITE,
      "--cases",
      cases,
      "--key",
      bob,
      "--holdout-store",
      store,
      "--json",
    ],
    dir,
    {},
    true,
  );
  expect(published.code, published.stderr).toBe(0);
  const reference = (envelope(published).result as { holdoutReference: string }).holdoutReference;
  expect(reference).toBe(
    "holdout:sha256:8a904ea2f19db0f4c94b70077ee84406eb05a8ae2548b0b7c1b0fcc6bedaf60c",
  );
  const pin = envelope(await agboss(["signers", "pin", "--json"], dir)).result as {
    registryGenesisHash: string;
    minimumSequence: number;
    minimumHead: string;
  };
  const checkpoint = (
    envelope(
      await agboss(
        ["holdout", "verify", "--holdout-store", store, "--application", APPLICATION, "--json"],
        dir,
      ),
    ).result as { checkpoint: string }
  ).checkpoint;
  const env: NodeJS.ProcessEnv = {
    CI: "true",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF_PROTECTED: "true",
    AGBOSS_SIGNERS_ROOT: pin.registryGenesisHash,
    AGBOSS_SIGNERS_CHECKPOINT: `${String(pin.minimumSequence)}:${pin.minimumHead}`,
    AGBOSS_HOLDOUT_CHECKPOINT: checkpoint,
  };
  const context = (
    values: Record<string, string> = {},
    over: NodeJS.ProcessEnv = {},
  ): CommandContext => ({
    command: "gate run",
    values: {
      application: APPLICATION,
      project: dir,
      "attest-key": ci,
      "holdout-store": store,
      ...values,
    },
    positionals: [],
    json: false,
    io: {
      cwd: dir,
      env: { ...env, ...over },
      trustedEnv: { ...env, ...over },
      stdinIsTTY: false,
      stdout: { write: () => true },
      stderr: { write: () => true },
      registerTypeScript: false,
    },
    say: () => undefined,
    warn: () => undefined,
  });
  return { dir, context, store };
}
