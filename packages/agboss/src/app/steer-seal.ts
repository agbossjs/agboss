import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PiiKeyPurpose, purposeKeyOf } from "../pii/key-hierarchy.js";
import type { SealKeys } from "./sealed-checkpointer.js";

/**
 * An operator's directive sealed on its tree's fence row (#1529, #1401): AES-256-GCM under the key the
 * application's `piiSecret` derives for it (`PiiKeyPurpose.SteerSeal`), bound to its tree and its id — a
 * sealed text moved to another tree or directive does not open. Written under the current key; opened with
 * it, then with the previous one. `iv (12) | ciphertext | tag (16)`, base64.
 */

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** What a sealed directive is bound to. */
export interface SteerSealSite {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly steerId: string;
}

const aadOf = (site: SteerSealSite): Buffer =>
  Buffer.from(`${site.tenantId}\u0000${site.rootExecutionId}\u0000${site.steerId}`);

/** `instruction` sealed under the current key for `site`. */
export function sealedInstructionOf(
  keys: SealKeys,
  site: SteerSealSite,
  instruction: string,
): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", purposeKeyOf(keys.key, PiiKeyPurpose.SteerSeal), iv);
  cipher.setAAD(aadOf(site));
  const body = Buffer.concat([cipher.update(instruction), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
}

/** The instruction `sealed` holds for `site`; `undefined` when neither key opens it (lost, rotated out, moved). */
export function openedInstructionOf(
  keys: SealKeys,
  site: SteerSealSite,
  sealed: string,
): string | undefined {
  const raw = Buffer.from(sealed, "base64");
  const roots = keys.previousKey === undefined ? [keys.key] : [keys.key, keys.previousKey];
  // the keys derived first, outside the attempts: only a seal they do not open is `undefined`
  for (const key of roots.map((root) => purposeKeyOf(root, PiiKeyPurpose.SteerSeal))) {
    try {
      // a text too short to hold an iv and a tag fails here too: no key opens it
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
      decipher.setAAD(aadOf(site));
      decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
      const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    } catch {
      // the other key, if any: the text is never in an error
    }
  }
  return undefined;
}
