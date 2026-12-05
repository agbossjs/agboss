import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  EVAL_CACHE_ATTESTATION_FILE,
  isAttestedCacheName,
  parseCacheAttestation,
  sha256Hex,
  type EvalCacheAttestationFile,
} from "@agboss/core/internal";
import { CliError } from "../cli/errors.js";
import { MAX_ENTRY_BYTES } from "./replay-store.js";

/**
 * The attestation file and the files it covers (#863 part C, decision 142), as the disk has them: `cache-attestation.json`
 * is a flat regular file in the cache folder — never a link, never a folder — and the files it lists are the flat regular
 * files of the folder that are entries of the cache. Anything else in the folder (a link, a folder, a temporary file, a
 * file under a name no entry has) is none of the cache's and is never listed, never read.
 */

/** The attestation file is a list of names and digests: one over this is no attestation. */
export const MAX_ATTESTATION_BYTES = 16 * 1024 * 1024;

/** What the folder has of an attestation. */
export type AttestationOnDisk =
  | { readonly kind: "absent" }
  | { readonly kind: "unusable"; readonly why: string }
  | { readonly kind: "found"; readonly file: EvalCacheAttestationFile };

/** The attestation file in `dir`, read only as what it is: a regular file of a bounded size that is exactly an attestation. */
export function attestationOf(dir: string): AttestationOnDisk {
  const path = join(dir, EVAL_CACHE_ATTESTATION_FILE);
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return { kind: "absent" };
  }
  if (stat.isSymbolicLink()) return { kind: "unusable", why: "cache-attestation.json is a link" };
  if (!stat.isFile()) return { kind: "unusable", why: "cache-attestation.json is not a file" };
  if (stat.size > MAX_ATTESTATION_BYTES)
    return { kind: "unusable", why: "cache-attestation.json is too large" };
  try {
    const parsed = parseCacheAttestation(JSON.parse(readFileSync(path, "utf8")));
    return parsed === undefined
      ? { kind: "unusable", why: "cache-attestation.json is not an attestation" }
      : { kind: "found", file: parsed };
  } catch {
    return { kind: "unusable", why: "cache-attestation.json is not JSON" };
  }
}

/** The names of the cache's files in `dir`: flat regular files an attestation covers, in code-unit order; a link or a folder is none. */
export function cacheNamesOf(dir: string): readonly string[] {
  return readdirSync(dir)
    .filter((name) => {
      if (!isAttestedCacheName(name)) return false;
      try {
        const stat = lstatSync(join(dir, name));
        return stat.isFile() && stat.size <= MAX_ENTRY_BYTES;
      } catch {
        return false;
      }
    })
    .sort();
}

/** The sha-256 of the raw bytes of every cache file in `dir`, by name. */
export function digestsOfCache(dir: string): Readonly<Record<string, string>> {
  return Object.fromEntries(
    cacheNamesOf(dir).map((name) => [name, sha256Hex(readFileSync(join(dir, name)))]),
  );
}

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Writes the attestation whole or not at all; a link in its place is refused, never followed. */
export function writeAttestation(dir: string, file: EvalCacheAttestationFile): void {
  const path = join(dir, EVAL_CACHE_ATTESTATION_FILE);
  if (isLink(path))
    throw new CliError(
      "gate",
      "gate.cache-attest-link",
      "the cache is not attested: cache-attestation.json is a link, which is never written through; remove it",
    );
  const temporary = join(
    dir,
    `.${EVAL_CACHE_ATTESTATION_FILE}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let handle: number | undefined;
  try {
    handle = openSync(temporary, "wx", 0o600);
    writeSync(handle, `${JSON.stringify(file, null, 2)}\n`);
    fsyncSync(handle);
    closeSync(handle);
    handle = undefined;
    renameSync(temporary, path);
  } catch (error) {
    if (handle !== undefined) closeSync(handle);
    try {
      unlinkSync(temporary);
    } catch {
      // nothing of the temporary file is left to remove
    }
    throw error;
  }
}
