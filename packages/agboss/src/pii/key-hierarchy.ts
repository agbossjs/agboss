import { createHmac, hkdfSync } from "node:crypto";

/**
 * The PII key hierarchy (#1269). One root, the application's PII key (`@DatabaseStorage({ piiSecret })`; a key of the instance when none is set, S94; a policy's own `pseudonymKey` for
 * its tokens), and below it one key per purpose: HKDF-SHA256 of the root under the purpose's own label.
 * No two purposes share a key, so one input never gives the same digest in two places (a token is never
 * a cache key, a cache key never a policy's hash), and no digest of one purpose tells anything of another.
 *
 * A purpose key is derived when it is used and never kept: not in a checkpoint, not in a cache, not in
 * a store. The one key an execution keeps is its own token key (#334, only without `piiSecret`): it is
 * the root of its pseudonyms alone, whose values its checkpoint holds anyway (`piiTokens`); every digest
 * kept beside it — a cached transcription's or redacted copy's key, a masked text's key, the policies'
 * hash — is under a purpose key of the application's (or the instance's) root, which no store holds.
 */

/** The purposes, each the HKDF `info` its key is derived under. A label is never reused: a new scheme is a new label. */
export enum PiiKeyPurpose {
  /** `tokenize()` tokens and `sensitive` fields' tokens, `<label:hex>`: bound to the tenant (`tenantDigestOf`). */
  Pseudonym = "agboss-pii-tokenize-v1",
  /** What a policy set masks with (`PiiPolicySet.fingerprint`): a cached transcription's key. */
  PolicyHash = "agboss/pii/policy-hash/v2",
  /** What a redactor is asked to hide, and the values it is told: a cached redacted copy's key. */
  FileCache = "agboss/files/cache-key/v2",
  /** A text an agent's loop has masked already (its `piiMasked` channel). */
  MaskCache = "agboss/pii/mask-cache/v3",
  /** What tells the surrogate of an object's key from every other (`KeySurrogates`): the key itself holds the value. */
  KeySurrogate = "agboss/pii/key-surrogate/v1",
  /** Which token key a policy set makes tokens with, inside its hash (never shown). */
  KeyId = "agboss/pii/key-id/v3",
  /** What seals the values a checkpoint holds (#1401): AES-256-GCM, never a digest or a token key. */
  CheckpointSeal = "agboss/pii/checkpoint-seal/v1",
  /** What an actor's lookup hash, pseudonym and organisation pseudonym are made with (#1471, `anonymisationSecret`). */
  ActorAnonymisation = "agboss/pii/actor-anonymisation/v1",
  /** What seals an actor id in the erasure job that anonymises it, for as long as the job runs (#1471): AES-256-GCM. */
  ErasureJobSeal = "agboss/pii/erasure-job-seal/v1",
  /** What seals an operator's directive on its tree's fence row (#1529): AES-256-GCM, for as long as it is pending. */
  SteerSeal = "agboss/pii/steer-seal/v1",
  /** What a summarised field's digest is made with (#1689): HMAC-SHA256 under it, bound to the tenant, never the raw secret. */
  FieldSummary = "agboss-field-summary-v1",
  /** What seals a queued root's payload — its input and contexts — in the root queue until a worker claims it (#1614): AES-256-GCM. */
  RootQueueSeal = "agboss/pii/root-queue-seal/v1",
  /** What seals an outbound call's request and result in its store (#1763): AES-256-GCM, for as long as the call is kept. */
  OutboundCallSeal = "agboss/pii/outbound-call-seal/v1",
  /** What a kept search's filter and custom scope id are digested under (#1477), bound to the tenant and the `@Rag`: compared, never read. */
  RagSearch = "agboss/rag/search-identity/v1",
  /** What an exported execution record is sealed with (#1621): an HMAC of the whole record, checked before a live fork starts from it. */
  RecordSeal = "agboss/history/record-seal/v1",
  /** What seals a reflection anomaly sample's masked preview (#1664): AES-256-GCM, bound to tenantId and executionId. */
  AnomalyPreviewSeal = "agboss/pii/anomaly-preview-seal/v1",
}

/** The HKDF salt: fixed, the hierarchy's own name (RFC 5869 §3.1 — a salt is optional; a fixed one separates it from other uses of the root). */
const SALT = "agboss/pii-key-hierarchy";

const KEY_BYTES = 32;

/** The key of one purpose under `root`: HKDF-SHA256, 32 bytes. Derived on every use, never kept. */
export const purposeKeyOf = (root: string, purpose: PiiKeyPurpose): Buffer =>
  Buffer.from(hkdfSync("sha256", root, SALT, purpose, KEY_BYTES));

/** The key a summarised field's digest is made under (#1689), derived from `root` (`anonymisationSecret`, else `piiSecret`); none without one. */
export const summaryKeyOf = (root: string | undefined): Buffer | undefined =>
  root === undefined ? undefined : purposeKeyOf(root, PiiKeyPurpose.FieldSummary);

/** The HMAC-SHA256 of `text` under the key of `purpose` below `root`, in hex. */
export const purposeDigestOf = (root: string, purpose: PiiKeyPurpose, text: string): string =>
  createHmac("sha256", purposeKeyOf(root, purpose)).update(text).digest("hex");

/** `purposeDigestOf` under a key of one tenant's own: the same text at another tenant gives another digest. */
export const tenantDigestOf = (
  root: string,
  purpose: PiiKeyPurpose,
  tenantId: string,
  text: string,
): string => purposeDigestOf(purposeDigestOf(root, purpose, tenantId), purpose, text);
