import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  canonicalDigest,
  headsOf,
  policyOfYaml,
  verifyLedger,
  verifyRegistry,
  type RegistryPin,
  type SigningMode,
  type VerifiedLedger,
  type VerifiedRegistry,
} from "@agboss/core/internal";
import { textOption, type CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";

/**
 * Where the trust files are and what is pinned (#1467, ADR-0038): `eval/approvals.jsonl` (the ledger),
 * `signers.jsonl` (the registry), the pin outside the repository — `AGBOSS_SIGNERS_ROOT` and
 * `AGBOSS_SIGNERS_MINIMUM_SEQUENCE` in CI, else a file in the operating system's config directory keyed by
 * the repository's git common directory, which every worktree shares.
 */

export interface TrustPaths {
  readonly ledger: string;
  readonly signers: string;
}

/** The files, from `--ledger` / `--signers` or the project's own places. */
export function trustPathsOf(context: CommandContext, root: string): TrustPaths {
  const given = (name: string): string | undefined => {
    const value = textOption(context.values, name);
    return value === undefined ? undefined : resolve(context.io.cwd, value);
  };
  return {
    ledger: given("ledger") ?? join(root, "eval", "approvals.jsonl"),
    signers: given("signers") ?? join(root, "signers.jsonl"),
  };
}

/** The signature level the project's `gates.yaml` requires; `hardware` while none says otherwise (the dormant Day-0 default). */
export function signingModeOf(root: string): SigningMode {
  const gates = ["gates.yaml", "gates.yml"].map((name) => join(root, name)).find(existsSync);
  if (gates === undefined) return "hardware";
  const mode = (policyOfYaml(readFileSync(gates, "utf8")) as { signing?: { mode?: string } } | null)
    ?.signing?.mode;
  return mode === "ssh-key" || mode === "none" || mode === "hardware" ? mode : "hardware";
}

/** `<repo-id>`: the hash of the real path of the git common directory (the same in every worktree), else of the root. */
export function repoIdOf(root: string): { readonly id: string; readonly canonicalKey: string } {
  const git = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" });
  const raw = git.status === 0 ? git.stdout.trim() : "";
  const canonicalKey = realpathSync(raw === "" ? root : resolve(root, raw));
  return { id: createHash("sha256").update(canonicalKey).digest("hex").slice(0, 24), canonicalKey };
}

const configDirOf = (env: NodeJS.ProcessEnv): string =>
  process.platform === "win32"
    ? join(env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "agboss", "pins")
    : join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "agboss", "pins");

const pinFileOf = (root: string, env: NodeJS.ProcessEnv): string =>
  join(configDirOf(env), `${repoIdOf(root).id}.json`);

/** What is pinned: the environment (CI), else the local pin. */
export function pinOf(
  root: string,
  env: NodeJS.ProcessEnv,
): RegistryPin & { readonly source: "env" | "local" | "none" } {
  const genesis = env.AGBOSS_SIGNERS_ROOT;
  const minimum = env.AGBOSS_SIGNERS_MINIMUM_SEQUENCE;
  if (genesis !== undefined && genesis !== "")
    return {
      genesisHash: genesis,
      ...(minimum === undefined ? {} : { minimumSequence: Number(minimum) }),
      source: "env",
    };
  const file = pinFileOf(root, env);
  if (!existsSync(file)) return { source: "none" };
  const local = JSON.parse(readFileSync(file, "utf8")) as {
    registryGenesisHash: string;
    minimumSequence: number;
  };
  return {
    genesisHash: local.registryGenesisHash,
    minimumSequence: local.minimumSequence,
    source: "local",
  };
}

/** Writes the local pin; the minimum sequence only ever advances. */
export function saveLocalPin(
  root: string,
  env: NodeJS.ProcessEnv,
  genesisHash: string,
  sequence: number,
): string {
  const file = pinFileOf(root, env);
  const before = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as {
        minimumSequence?: number;
        registryGenesisHash?: string;
      })
    : {};
  if (before.registryGenesisHash !== undefined && before.registryGenesisHash !== genesisHash)
    throw new CliError(
      "conflict",
      "signers.pin-conflict",
      `the local pin (${file}) holds another root: a trust anchor is never overwritten by a command — a person deletes the pin file to reset it`,
    );
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ canonicalKey: repoIdOf(root).canonicalKey, registryGenesisHash: genesisHash, minimumSequence: Math.max(before.minimumSequence ?? 0, sequence), pinnedAt: new Date().toISOString() }, null, 2)}\n`,
  );
  return file;
}

const STRICTNESS: readonly SigningMode[] = ["none", "ssh-key", "hardware"];

/** The stricter of two signature levels. */
const stricter = (a: SigningMode, b: SigningMode): SigningMode =>
  STRICTNESS.indexOf(a) >= STRICTNESS.indexOf(b) ? a : b;

/**
 * The signature level the last approved project policy required, read from the part digest the ledger
 * recorded; none when the policy was never approved. An unapproved edit of `gates.yaml` can raise the
 * level but never lower it (#1466 decision 11: the policy is protected).
 */
function approvedModeOf(ledgerText: string, registry: VerifiedRegistry): SigningMode | undefined {
  const lenient = verifyLedger(ledgerText, registry, "none");
  const head = headsOf(lenient.records).get("project-policy")?.[0];
  const recorded = head?.entry.parts?.signature;
  return STRICTNESS.find((level) => canonicalDigest(level) === recorded);
}

/** Everything read from the trust files. */
export interface TrustState {
  readonly paths: TrustPaths;
  readonly registryText: string | undefined;
  readonly ledgerText: string;
  readonly registry: VerifiedRegistry | undefined;
  readonly ledger: VerifiedLedger | undefined;
  readonly mode: SigningMode;
  readonly pin: ReturnType<typeof pinOf>;
}

/** Reads and verifies the registry and the ledger; with no registry nothing is signed yet (`registry` undefined). */
export function readTrust(context: CommandContext, root: string): TrustState {
  const paths = trustPathsOf(context, root);
  const registryText = existsSync(paths.signers) ? readFileSync(paths.signers, "utf8") : undefined;
  const ledgerText = existsSync(paths.ledger) ? readFileSync(paths.ledger, "utf8") : "";
  const pin = pinOf(root, context.io.env);
  const registry = registryText === undefined ? undefined : verifyRegistry(registryText, pin);
  const approved = registry === undefined ? undefined : approvedModeOf(ledgerText, registry);
  const declared = signingModeOf(root);
  const mode = approved === undefined ? declared : stricter(declared, approved);
  const ledger = registry === undefined ? undefined : verifyLedger(ledgerText, registry, mode);
  return { paths, registryText, ledgerText, registry, ledger, mode, pin };
}
