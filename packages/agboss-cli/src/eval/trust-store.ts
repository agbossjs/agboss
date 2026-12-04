import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  approvedSigningLevelOf,
  policyOfYaml,
  verifyLedger,
  verifyRegistry,
  type RegistryPin,
  type SigningMode,
  type VerifiedLedger,
  type VerifiedRegistry,
} from "@agboss/core/internal";
import { textOption, type CommandContext, trustedEnvOf } from "../cli/context.js";
import { CliError } from "../cli/errors.js";

/**
 * Where the trust files are and what is pinned (#1467, ADR-0038): `eval/approvals.jsonl` (the ledger),
 * `signers.jsonl` (the registry), the pin outside the repository — `AGBOSS_SIGNERS_ROOT` and
 * `AGBOSS_SIGNERS_MINIMUM_SEQUENCE` and `AGBOSS_SIGNERS_HEAD` (the hash of that record) in CI, else a file in the operating system's config directory keyed by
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
  const head = env.AGBOSS_SIGNERS_HEAD;
  if (genesis !== undefined && genesis !== "")
    return {
      genesisHash: genesis,
      // strict: "5x" or "" is not 5 and not 0 — NaN makes the registry fail closed instead of skipping the check
      ...(minimum === undefined
        ? {}
        : { minimumSequence: /^\d{1,15}$/.test(minimum) ? Number(minimum) : Number.NaN }),
      // a head that is no hash matches no record: the registry fails closed
      ...(head === undefined
        ? {}
        : { minimumHead: /^[0-9a-f]{64}$/.test(head) ? head : "malformed" }),
      source: "env",
    };
  const file = pinFileOf(root, env);
  if (!existsSync(file)) return { source: "none" };
  const local = JSON.parse(readFileSync(file, "utf8")) as {
    registryGenesisHash: string;
    minimumSequence: number;
    minimumHead?: string;
  };
  return {
    genesisHash: local.registryGenesisHash,
    minimumSequence: local.minimumSequence,
    ...(local.minimumHead === undefined ? {} : { minimumHead: local.minimumHead }),
    source: "local",
  };
}

/** Writes the local pin: the sequence and the hash of its record only ever advance together. */
export function saveLocalPin(
  root: string,
  env: NodeJS.ProcessEnv,
  genesisHash: string,
  sequence: number,
  head: string,
): string {
  const file = pinFileOf(root, env);
  const before = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as {
        minimumSequence?: number;
        minimumHead?: string;
        registryGenesisHash?: string;
      })
    : {};
  if (before.registryGenesisHash !== undefined && before.registryGenesisHash !== genesisHash)
    throw new CliError(
      "conflict",
      "signers.pin-conflict",
      `the local pin (${file}) holds another root: a trust anchor is never overwritten by a command — a person deletes the pin file to reset it`,
    );
  const advances = before.minimumSequence === undefined || sequence > before.minimumSequence;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ canonicalKey: repoIdOf(root).canonicalKey, registryGenesisHash: genesisHash, minimumSequence: advances ? sequence : before.minimumSequence, minimumHead: advances ? head : before.minimumHead, pinnedAt: new Date().toISOString() }, null, 2)}\n`,
  );
  return file;
}

const STRICTNESS: readonly SigningMode[] = ["none", "ssh-key", "hardware"];

/** The stricter of two signature levels. */
const stricter = (a: SigningMode, b: SigningMode): SigningMode =>
  STRICTNESS.indexOf(a) >= STRICTNESS.indexOf(b) ? a : b;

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

/** CI has no local pin to fall back on: a registry whose root, minimum sequence and head are not all pinned does not count there. */
function pinFor(env: NodeJS.ProcessEnv, pin: ReturnType<typeof pinOf>): RegistryPin {
  const inCi = env.CI !== undefined && !["", "false", "0"].includes(env.CI);
  return inCi ? { ...pin, requirePin: true } : pin;
}

/**
 * The registry and the signature level in force: the approved level is walked from the declared one, and
 * the registry it is read against is held to that level — a registry read at a weaker level than the one
 * in force is read again at it.
 */
function levelAndRegistry(
  registryText: string | undefined,
  ledgerText: string,
  pinned: RegistryPin,
  declared: SigningMode,
): { readonly mode: SigningMode; readonly registry: VerifiedRegistry | undefined } {
  if (registryText === undefined) return { mode: declared, registry: undefined };
  const base = verifyRegistry(registryText, pinned, declared);
  const approved = approvedSigningLevelOf(ledgerText, base, declared);
  // the registry's own ratchet (a hardware genesis, a `require-hardware` record) is a floor `gates.yaml` cannot lower
  const floor: SigningMode = base.hardwareSince === undefined ? "none" : "hardware";
  const mode = stricter(floor, approved === undefined ? declared : stricter(declared, approved));
  return { mode, registry: mode === declared ? base : verifyRegistry(registryText, pinned, mode) };
}

/** Reads and verifies the registry and the ledger; with no registry nothing is signed yet (`registry` undefined). */
export function readTrust(context: CommandContext, root: string): TrustState {
  const paths = trustPathsOf(context, root);
  const registryText = existsSync(paths.signers) ? readFileSync(paths.signers, "utf8") : undefined;
  const ledgerText = existsSync(paths.ledger) ? readFileSync(paths.ledger, "utf8") : "";
  const pin = pinOf(root, trustedEnvOf(context.io));
  const { mode, registry } = levelAndRegistry(
    registryText,
    ledgerText,
    pinFor(trustedEnvOf(context.io), pin),
    signingModeOf(root),
  );
  const ledger = registry === undefined ? undefined : verifyLedger(ledgerText, registry, mode);
  return { paths, registryText, ledgerText, registry, ledger, mode, pin };
}
