import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HIDDEN_CASES } from "../fixtures/cli/holdout/holdout-set.js";
import { agboss, envelope, type AgbossCall } from "./agboss.js";

/** A project with a registry, a custodian, CI's attester and a store beside it (#1468): the world the holdout verbs are tried in. */
export const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
export const APPLICATION = new URL(
  "../fixtures/cli/holdout/holdout.application.ts",
  import.meta.url,
).pathname;
export const BUDGET_APPLICATION = new URL(
  "../fixtures/cli/holdout-budget/holdout-budget.application.ts",
  import.meta.url,
).pathname;
export const PAIR_APPLICATION = new URL(
  "../fixtures/cli/holdout-pair/holdout-pair.application.ts",
  import.meta.url,
).pathname;
export const EMPTY_APPLICATION = new URL(
  "../fixtures/cli/gate-eval-empty/gate-eval-empty.application.ts",
  import.meta.url,
).pathname;
export const SUITE = "lookup-agent-eval-suite";
export const REFERENCE =
  "holdout:sha256:ed8441165ec4f3b1c8ede6af99704aa2529a4a14070de69b9b24703756de7b96";

export interface World {
  readonly dir: string;
  readonly store: string;
  readonly keys: string;
  readonly alice: string;
  readonly bob: string;
  readonly ci: string;
  /** The hidden cases of the fixture as a JSONL file. */
  readonly cases: string;
  /** `agboss holdout <argv>` in the project with the store; a terminal unless `tty` says not. */
  readonly holdout: (
    argv: readonly string[],
    how?: { readonly tty?: boolean; readonly env?: NodeJS.ProcessEnv; readonly store?: boolean },
  ) => Promise<AgbossCall>;
  readonly any: (argv: readonly string[], tty?: boolean) => Promise<AgbossCall>;
}

/** Makes a key pair named `name` under `dir` and returns its path. */
export function keyIn(dir: string, name: string): string {
  execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", join(dir, name), "-C", name], {
    stdio: "pipe",
  });
  return join(dir, name);
}

/**
 * Starts the project: `gates` is the policy file (`gates.yaml` by default; `gates.yml` has the signing level only, so the project
 * has no policy of its own to the gate), the registry has an approver, a custodian and an attester, and the store is empty.
 */
export async function world(
  how: { readonly gatesFile?: string; readonly gatesText?: string } = {},
): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), "agboss-holdout-world-"));
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  writeFileSync(
    join(dir, how.gatesFile ?? "gates.yaml"),
    how.gatesText ?? "signing:\n  mode: ssh-key\n",
  );
  const keys = mkdtempSync(join(tmpdir(), "agboss-holdout-world-keys-"));
  const [alice, bob, ci] = [keyIn(keys, "alice"), keyIn(keys, "bob"), keyIn(keys, "ci")];
  const store = mkdtempSync(join(tmpdir(), "agboss-holdout-world-store-"));
  const cases = join(keys, "cases.jsonl");
  writeFileSync(cases, `${HIDDEN_CASES.map((one) => JSON.stringify(one)).join("\n")}\n`);
  const any = (argv: readonly string[], tty = false): Promise<AgbossCall> =>
    agboss([...argv, "--json"], dir, {}, tty);
  const sign = async (argv: readonly string[]): Promise<void> => {
    const call = await any(argv);
    if (call.code !== 0) throw new Error(`${argv.join(" ")}: ${call.stderr}`);
  };
  await sign(["signers", "init", "--key", alice, "--id", "alice"]);
  await sign([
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
  ]);
  await sign([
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
  ]);
  return {
    dir,
    store,
    keys,
    alice,
    bob,
    ci,
    cases,
    any,
    holdout: (argv, opts = {}) =>
      agboss(
        ["holdout", ...argv, ...(opts.store === false ? [] : ["--holdout-store", store]), "--json"],
        dir,
        opts.env ?? {},
        opts.tty ?? true,
      ),
  };
}

/** The error of a failed call's envelope. */
export const errorOf = (call: AgbossCall): { code: string; exitCode: number; message: string } =>
  envelope(call).error as { code: string; exitCode: number; message: string };

/** The result of a call's envelope. */
export const resultOf = (call: AgbossCall): Record<string, unknown> =>
  envelope(call).result as Record<string, unknown>;

/** The files a call's envelope says it changed. */
export const modifiedOf = (call: AgbossCall): unknown =>
  (envelope(call) as { modified?: unknown }).modified;
