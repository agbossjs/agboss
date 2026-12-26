import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { SealKeys } from "../app/sealed-checkpointer.js";
import { PiiKeyPurpose, purposeKeyOf } from "../pii/key-hierarchy.js";

/**
 * Bounded PII-masked input/output previews on reflection anomaly samples (#1664 AC4, #1030).
 * When the application configures `@DatabaseStorage({ piiSecret })`, the preview is sealed with
 * AES-256-GCM under `PiiKeyPurpose.AnomalyPreviewSeal` and AAD `${tenantId}:${executionId}:anomaly`
 * (`iv (12) | ciphertext | tag (16)`, base64). Opening fails closed on wrong tenant, execution, key,
 * tampering, or unsealed plaintext in a sealed application.
 */

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Upper bound on the serialized masked preview JSON before sealing. */
export const MAX_PREVIEW_CHARS = 4096;

/** What a sealed anomaly preview is bound to. */
export interface PreviewSealSite {
  readonly tenantId: string;
  readonly executionId: string;
}

/** A masked preview wrapped as untrusted production data (#1030, #1664 AC4). */
export interface ReflectionUntrustedPreview {
  readonly untrusted: true;
  readonly origin: "production-trace";
  readonly executionId: string;
  readonly preview: unknown;
}

const aadOf = (site: PreviewSealSite): Buffer =>
  Buffer.from(`${site.tenantId}:${site.executionId}:anomaly`);

/** Serializes a masked `{ input, output? }` preview bounded to `MAX_PREVIEW_CHARS`. */
export function boundedPreviewJson(value: {
  readonly input: unknown;
  readonly output?: unknown;
}): string {
  const payload = value.output === undefined ? { input: value.input } : value;
  const serialized = JSON.stringify(payload);
  if (serialized.length <= MAX_PREVIEW_CHARS) return serialized;
  return JSON.stringify({ truncated: true, preview: serialized.slice(0, MAX_PREVIEW_CHARS) });
}

/** Seals `previewJson` under `keys` for `site`; returns plain JSON when no `piiSecret` is configured. */
export function sealedPreviewOf(
  keys: SealKeys | undefined,
  site: PreviewSealSite,
  previewJson: string,
): string {
  if (keys === undefined) return previewJson;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(
    "aes-256-gcm",
    purposeKeyOf(keys.key, PiiKeyPurpose.AnomalyPreviewSeal),
    iv,
  );
  cipher.setAAD(aadOf(site));
  const body = Buffer.concat([cipher.update(previewJson), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
}

function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Opens a stored `maskedPreviewPayload`; returns `undefined` when it cannot be opened or parsed. */
export function openedPreviewOf(
  keys: SealKeys | undefined,
  site: PreviewSealSite,
  stored: string,
): unknown {
  if (keys === undefined) return parseJsonOrUndefined(stored);
  const raw = Buffer.from(stored, "base64");
  const roots = keys.previousKey === undefined ? [keys.key] : [keys.key, keys.previousKey];
  for (const key of roots.map((root) => purposeKeyOf(root, PiiKeyPurpose.AnomalyPreviewSeal))) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
      decipher.setAAD(aadOf(site));
      decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
      const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
      const text = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
      return parseJsonOrUndefined(text);
    } catch {
      // Try the previous key, if any; never leak ciphertext or key material in an error.
    }
  }
  return undefined;
}

/** Wraps an opened masked preview inside the `#1030` untrusted production-trace envelope. */
export const untrustedPreviewOf = (
  executionId: string,
  preview: unknown,
): ReflectionUntrustedPreview => ({
  untrusted: true,
  origin: "production-trace",
  executionId,
  preview,
});
