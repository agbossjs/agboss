import { z } from "zod";
import { retiredProblemOf, sequenceProblemOf } from "../../manifest/attestation.js";
import { canonicalDigest, canonicalJson, sha256Hex } from "../../trust/canonical.js";
import { SignerRole, type VerifiedRegistry } from "../../trust/registry.js";
import { verifySshsig } from "../../trust/sshsig.js";

/**
 * The attestation of the eval cache (#863 part C, decision 142): what lets a pull request replay what the protected gate
 * measured. The cache is a derived artifact of one machine's runs and the working tree of a pull request can write it, so
 * a pull request trusts a cache only when an attester signed the digests of its files — in its own SSHSIG namespace, bound
 * to the registry — and only for the files that are listed. Verification is `node:crypto` alone, like the build's own:
 * no `ssh-keygen`, no network. Pure: the files and the registry are the caller's.
 *
 * The file is `.agboss/eval-cache/cache-attestation.json`: a flat, regular file, never a link, never tracked by git.
 */

/** The namespace the attester signs in; a signature of another namespace (the build's, the registry's) never counts. */
export const EVAL_CACHE_ATTESTATION_NAMESPACE = "agboss.eval-cache.v1";

/** The shape version of the attestation file; a file of another one is no attestation. */
export const EVAL_CACHE_ATTESTATION_SCHEMA = 1;

/** The attestation's own file name in the cache folder. */
export const EVAL_CACHE_ATTESTATION_FILE = "cache-attestation.json";

/** The files an attestation covers: a replayed step, run or verdict, and the Judge Gate's verdict — flat, by exact name. */
const ATTESTED_NAME = /^(?:replay-(?:step|run|judge)|judge-gate)-[0-9a-f]{32}\.json$/u;

/** Whether `name` is a file of the cache an attestation lists: never the attestation itself, never a temporary file. */
export const isAttestedCacheName = (name: string): boolean => ATTESTED_NAME.test(name);

/** What the attester signs the digest of. */
export interface EvalCacheBody {
  readonly schema: typeof EVAL_CACHE_ATTESTATION_SCHEMA;
  /** ISO 8601 instant the cache was attested. */
  readonly attestedAt: string;
  /** The commit the cache was measured on. */
  readonly commitHash: string;
  /** File name → the sha-256 of its raw bytes, in code-unit order of the name. */
  readonly entries: Readonly<Record<string, string>>;
}

/** The attester's signature, and the registry it is bound to. */
export interface EvalCacheAttestation {
  /** The fingerprint of the attester's key. */
  readonly signer: string;
  /** `genesisHash` of the registry the attestation is bound to. */
  readonly registryGenesisHash: string;
  /** The registry's sequence the attester signed at: its signer existed then and was not yet retired. */
  readonly registrySequence: number;
  /** The armored SSHSIG. */
  readonly signature: string;
}

/** `cache-attestation.json` as written. */
export interface EvalCacheAttestationFile extends EvalCacheBody {
  readonly attestation: EvalCacheAttestation;
}

/** The body of an attestation of `entries`, the names in code-unit order whatever order they were given in. */
export function cacheBodyOf(
  entries: Readonly<Record<string, string>>,
  attestedAt: string,
  commitHash: string,
): EvalCacheBody {
  const sorted: Record<string, string> = {};
  // an entry is `[name, digest]`: the default order compares the names first (`,` sorts before any character of a name), by code unit
  for (const [name, digest] of Object.entries(entries).sort()) sorted[name] = digest;
  return { schema: EVAL_CACHE_ATTESTATION_SCHEMA, attestedAt, commitHash, entries: sorted };
}

const bodyOf = (file: EvalCacheBody): EvalCacheBody => ({
  schema: file.schema,
  attestedAt: file.attestedAt,
  commitHash: file.commitHash,
  entries: file.entries,
});

/** The digest of the body: signing the file never changes it. */
export const cacheDigestOf = (file: EvalCacheBody): string => canonicalDigest(bodyOf(file));

/** What the attester signs: the body's digest and the registry the attestation is bound to. */
export const cacheAttestationPayloadOf = (
  cacheDigest: string,
  registryGenesisHash: string,
  registrySequence: number,
): string => canonicalJson({ cacheDigest, registryGenesisHash, registrySequence });

const Digest = z.string().regex(/^[0-9a-f]{64}$/u);

const FileSchema = z.strictObject({
  schema: z.literal(EVAL_CACHE_ATTESTATION_SCHEMA),
  attestedAt: z.string(),
  commitHash: z.string(),
  entries: z.record(z.string().regex(ATTESTED_NAME), Digest),
  attestation: z.strictObject({
    signer: z.string(),
    registryGenesisHash: z.string(),
    registrySequence: z.number().int().nonnegative(),
    signature: z.string(),
  }),
});

/** The attestation file as `raw` says it, or `undefined` for anything that is not exactly one (a miss, never a throw). */
export function parseCacheAttestation(raw: unknown): EvalCacheAttestationFile | undefined {
  const read = FileSchema.safeParse(raw);
  return read.success ? read.data : undefined;
}

/** What the registry has to be for an attestation to rest on it at all. */
function registryProblemOf(registry: VerifiedRegistry): string | undefined {
  if (registry.genesisHash === undefined) return "the project has no signers registry";
  return registry.findings.some((one) => one.severity === "error")
    ? "the signers registry does not verify"
    : undefined;
}

/**
 * Why the attestation does not count against the registry (the base branch's, verified against its external pin by the
 * caller); none when it does. The registry it is bound to, a signer that is an attester and is not revoked, a sequence
 * its signer existed at, a retirement that came after it, and the signature itself in `EVAL_CACHE_ATTESTATION_NAMESPACE`.
 */
export function cacheAttestationProblemOf(
  file: EvalCacheAttestationFile,
  registry: VerifiedRegistry,
): string | undefined {
  const broken = registryProblemOf(registry);
  if (broken !== undefined) return broken;
  const { attestation } = file;
  if (attestation.registryGenesisHash !== registry.genesisHash)
    return "the attestation is bound to another registry";
  const signer = [...registry.signers.values()].find(
    (one) => one.key.fingerprint === attestation.signer,
  );
  if (signer === undefined) return "the attestation is signed by a key no registered signer holds";
  if (signer.role !== SignerRole.Attester) return `${signer.id} is not an attester`;
  if (signer.status === "revoked") return `${signer.id}'s key is revoked`;
  const bound = sequenceProblemOf(attestation, signer, registry);
  if (bound !== undefined) return bound.message;
  const retired = retiredProblemOf(attestation, signer, registry);
  if (retired !== undefined) return retired.message;
  const checked = verifySshsig(
    attestation.signature,
    cacheAttestationPayloadOf(
      cacheDigestOf(file),
      attestation.registryGenesisHash,
      attestation.registrySequence,
    ),
    { namespace: EVAL_CACHE_ATTESTATION_NAMESPACE },
  );
  return checked.ok && checked.key.fingerprint === attestation.signer
    ? undefined
    : "the attestation's signature does not verify";
}

/**
 * Why the raw bytes of the cache file `name` are not what the attestation signed; none when they are. Asked of the bytes
 * as read, before they are parsed: a file the attestation does not list, or one changed after it, is not read at all.
 */
export function cacheEntryProblemOf(
  file: EvalCacheAttestationFile,
  name: string,
  bytes: Uint8Array,
): string | undefined {
  const signed = Object.hasOwn(file.entries, name) ? file.entries[name] : undefined;
  if (signed === undefined) return `${name} is not listed by the attestation`;
  return sha256Hex(bytes) === signed ? undefined : `${name} changed after it was attested`;
}
