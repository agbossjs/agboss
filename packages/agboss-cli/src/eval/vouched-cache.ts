import { createHash } from "node:crypto";
import { isAttestedCacheName } from "@agboss/core/internal";

/**
 * The cache files this process's eval stage wrote itself, with the SHA-256 of the bytes it wrote (#863 part C): what the
 * protected gate attests afterwards. The digest is taken from the text at the moment of the write and the attestation signs
 * that digest — the file is never read back at attest time, so a file replaced after it was written is a file the attestation
 * does not vouch for. A hit read from the cache is never added: nothing authenticated it. Empty until a store writes, per
 * project root, in memory only.
 */
const WRITTEN = new Map<string, Map<string, string>>();

/** The files (by name, with the digest of what was written) the stores of the project at `root` wrote in this process. */
export function vouchedOf(root: string): Map<string, string> {
  const known = WRITTEN.get(root);
  if (known !== undefined) return known;
  const made = new Map<string, string>();
  WRITTEN.set(root, made);
  return made;
}

/** Notes that the store of `root` wrote `text` as `name`; names an attestation does not cover are not noted. */
export function noteWritten(root: string, name: string, text: string): void {
  if (isAttestedCacheName(name))
    vouchedOf(root).set(name, createHash("sha256").update(text).digest("hex"));
}
