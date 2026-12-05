import { existsSync } from "node:fs";
import {
  cacheAttestationPayloadOf,
  cacheAttestationProblemOf,
  cacheBodyOf,
  cacheDigestOf,
  EVAL_CACHE_ATTESTATION_NAMESPACE,
  JudgeGateTrigger,
  verifyRegistry,
  type EvalCacheAttestationFile,
  type VerifiedRegistry,
} from "@agboss/core/internal";
import { attesterKeyOf, attesterOf, registryOf } from "../cli/gate-build.js";
import { trustedEnvOf, type CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { baseRefOf, textAtRef } from "./baseline-presence.js";
import { attestationOf, writeAttestation } from "./cache-attestation-files.js";
import { vouchedOf } from "./vouched-cache.js";
import { runTrustedGit } from "./policy-git.js";
import { checkedCacheDirOf } from "./replay-store.js";
import { signWithSshKeygen } from "./ssh-sign.js";
import { pinFor, pinOf, readTrust, trustPathsOf } from "./trust-store.js";

/**
 * The attested eval cache (#863 part C, decision 142). The protected gate signs the digests of what its eval stage
 * measured and left in `.agboss/eval-cache/`; a pull request replays from that cache only when the signature checks
 * against the BASE branch's signers registry and the external pin (`AGBOSS_SIGNERS_ROOT`, `AGBOSS_SIGNERS_CHECKPOINT`) —
 * never against a registry or a key the branch under review brought. An attestation that is absent, broken or forged
 * leaves the cache untrusted: every value runs live (a forged one says so).
 */

/** What a pull request knows of the cache's attestation. */
export interface AttestedCache {
  /** Whether the cache's files may be replayed: an attester's signature that checks, over the digests of the files. */
  readonly isAttested: boolean;
  /** The verified attestation; only with `isAttested`. */
  readonly file: EvalCacheAttestationFile | undefined;
  /** Why an attestation that is there does not count; none when there is none or it counts. */
  readonly problem: string | undefined;
  /** A pull request's stores never write the cache, attested or not. */
  readonly isReadOnly: boolean;
}

/** A cache nobody signed. */
export const NOT_ATTESTED: AttestedCache = {
  isAttested: false,
  file: undefined,
  problem: undefined,
  isReadOnly: false,
};

/** A pull request's cache with no attestation: not read, and never written. */
const ABSENT: AttestedCache = { ...NOT_ATTESTED, isReadOnly: true };

const refused = (problem: string): AttestedCache => ({ ...ABSENT, problem });

/** The base branch's registry at its pin, or why there is none; held to hardware keys where the registry requires them. */
function baseRegistryOf(
  context: CommandContext,
  root: string,
  ref: string,
): VerifiedRegistry | string {
  const text = textAtRef(context.io.cwd, ref, trustPathsOf(context, root).signers);
  if (text === undefined) return "the base branch has no signers registry (signers.jsonl)";
  const env = trustedEnvOf(context.io);
  const pin = pinFor(env, pinOf(root, env));
  const registry = verifyRegistry(text, pin, "none");
  return registry.hardwareSince === undefined ? registry : verifyRegistry(text, pin, "hardware");
}

function checked(
  context: CommandContext,
  root: string,
  file: EvalCacheAttestationFile,
): AttestedCache {
  const ref = baseRefOf(context, "eval run");
  if (ref === undefined)
    return refused("no --base <ref>: an attestation is checked against the base branch's registry");
  const registry = baseRegistryOf(context, root, ref);
  const problem =
    typeof registry === "string" ? registry : cacheAttestationProblemOf(file, registry);
  return problem === undefined ? { ...ABSENT, isAttested: true, file } : refused(problem);
}

/**
 * The attestation of the cache of the project at `root`, as a pull request holds it: fail closed — a cache folder that
 * is a link or is tracked, an attestation that is a link, malformed or forged, a registry that does not verify, all leave
 * it untrusted; nothing throws.
 */
export function attestedCacheOf(context: CommandContext, root: string): AttestedCache {
  try {
    const dir = checkedCacheDirOf(root);
    if (!existsSync(dir)) return ABSENT;
    const found = attestationOf(dir);
    if (found.kind === "absent") return ABSENT;
    return found.kind === "unusable" ? refused(found.why) : checked(context, root, found.file);
  } catch (error) {
    // a `--base` that names no commit is the person's mistake, not a forged cache
    if (error instanceof CliError && error.kind === "usage") throw error;
    return refused("the attestation could not be checked");
  }
}

/** `attestedCacheOf` where the trigger asks for it — a pull request — and a cache nobody signed everywhere else. */
export const attestedCacheFor = (
  context: CommandContext,
  root: string,
  trigger: JudgeGateTrigger,
): AttestedCache =>
  trigger === JudgeGateTrigger.PullRequest ? attestedCacheOf(context, root) : NOT_ATTESTED;

/** The commit the cache was measured on; empty outside git (it only informs, no check rests on it). */
function commitOf(root: string): string {
  try {
    return runTrustedGit(root, ["rev-parse", "HEAD"]).trim();
  } catch {
    return "";
  }
}

/**
 * Signs the cache of the project at `root` with the attester's key (CI's own, no hardware) and writes
 * `cache-attestation.json`, after checking its own signature against the registry as a pull request will. Only the files this process's stores wrote are listed, by the digest taken at the write; a file planted, restored or left over — or replaced since — is not vouched for, and no hit read from the cache is. Nothing when
 * the project has no cache folder or no vouched files in it, no attester's key is named, or the project has no signers registry. Called only at the end of the protected gate, never from a pull request.
 */
export function writeCacheAttestation(
  context: CommandContext,
  root: string,
  now: Date,
): "written" | "skipped" {
  const keyPath = attesterKeyOf(context);
  if (keyPath === undefined || readTrust(context, root).registry === undefined) return "skipped";
  const dir = checkedCacheDirOf(root);
  if (!existsSync(dir)) return "skipped";
  const entries = Object.fromEntries(vouchedOf(root));
  if (Object.keys(entries).length === 0) return "skipped";
  const registry = registryOf(context);
  const signer = attesterOf(registry, keyPath);
  const sequence = registry.records.at(-1)?.seq ?? 0;
  const body = cacheBodyOf(entries, now.toISOString(), commitOf(root));
  const file: EvalCacheAttestationFile = {
    ...body,
    attestation: {
      signer: signer.key.fingerprint,
      registryGenesisHash: registry.genesisHash,
      registrySequence: sequence,
      signature: signWithSshKeygen(
        keyPath,
        EVAL_CACHE_ATTESTATION_NAMESPACE,
        cacheAttestationPayloadOf(cacheDigestOf(body), registry.genesisHash, sequence),
        trustedEnvOf(context.io),
      ),
    },
  };
  const refusal = cacheAttestationProblemOf(file, registry);
  if (refusal !== undefined)
    throw new CliError(
      "gate",
      "gate.attest-invalid",
      `the cache attestation does not verify: ${refusal}`,
    );
  writeAttestation(dir, file);
  return "written";
}
