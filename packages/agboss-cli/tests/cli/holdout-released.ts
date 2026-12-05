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
  readonly context: (
    values?: Record<string, string | undefined>,
    over?: NodeJS.ProcessEnv,
  ) => CommandContext;
  readonly store: string;
  readonly ci: string;
  readonly bob: string;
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
    "holdout:sha256:ed8441165ec4f3b1c8ede6af99704aa2529a4a14070de69b9b24703756de7b96",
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
  const baseValues: Record<string, string | undefined> = {
    application: APPLICATION,
    project: dir,
    "attest-key": ci,
    "holdout-store": store,
  };
  const context = (
    values: Record<string, string | undefined> = {},
    over: NodeJS.ProcessEnv = {},
  ): CommandContext => {
    const all = { ...baseValues, ...values };
    return {
      command: "gate run",
      values: Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)),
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
    };
  };
  return { dir, context, store, ci, bob };
}
