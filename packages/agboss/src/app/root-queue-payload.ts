import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import type { ExecutionContextValues } from "../flow/context/context-values.js";
import { PiiKeyPurpose, purposeKeyOf } from "../pii/key-hierarchy.js";
import { StoreError } from "../core/error-families/store-errors.js";
import type { PayloadCodec } from "../storage/payload-codec.js";
import { QueuedShadowSchema, type QueuedShadow } from "./queued-shadow.js";
import type { SealKeys } from "./sealed-checkpointer.js";

/**
 * What a queued root keeps in `root_execution_queue.payload` (#1614, ADR-0045): the JSON envelope `{ input, contexts }` —
 * the validated start input with its inline files already offloaded, and the execution's checked context values, its
 * deadline and inbound mesh among them. With the application's `piiSecret` the envelope is sealed (AES-256-GCM under
 * `PiiKeyPurpose.RootQueueSeal`, AAD the row's tenant, execution, owner, thread, workflow and start), so a copy moved to another row does not open; without
 * one it is plain JSON. The envelope's own parser is not strict: a later field (`traceparent`, #1611) is read by the
 * build that knows it and ignored by one that does not, with no change to a row already queued.
 *
 * With `@DatabaseStorage({ compression })` (#1689) the JSON bytes reaching the codec's `minBytes` are compressed first
 * (`compress → encrypt`): the plain text is then the codec's envelope (`agboss:cmp:v1:…`, text) and the sealed bytes hold
 * its binary form (`agboss:cmp:v1b:…`). A row that was not compressed is stored exactly as before, so a 0.1.3 row reads
 * unchanged; a compressed row is read by any build that knows the codec.
 */

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** What a payload is bound to: its row. */
export interface RootQueueSite {
  readonly tenantId: string;
  readonly executionId: string;
  readonly ownerId?: string | undefined;
  readonly threadId: string;
  readonly workflow: string;
  readonly start: string;
}

/** The envelope: the start's input (plain JSON) and the execution's context values. */
export interface RootQueuePayload {
  readonly input: unknown;
  readonly contexts: ExecutionContextValues;
  /** What a queued shadow (#1665) keeps; none for a live root. */
  readonly shadow?: QueuedShadow | undefined;
}

/** The envelope as a reader takes it: an object with `input` and `contexts`, and whatever else a newer build adds. */
const Envelope = z.looseObject({
  input: z.unknown(),
  contexts: z.custom<ExecutionContextValues>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  ),
  shadow: QueuedShadowSchema.optional(),
});

/** The row's whole identity, so a seal copied onto a row of another owner, thread, workflow or start does not open. */
const aadOf = (site: RootQueueSite): Buffer =>
  Buffer.from(
    JSON.stringify([
      site.tenantId,
      site.executionId,
      site.ownerId ?? null,
      site.threadId,
      site.workflow,
      site.start,
    ]),
  );

/** `bytes` sealed under the current key: iv, ciphertext and tag, as base64. */
function sealedBytes(keys: SealKeys, site: RootQueueSite, bytes: Uint8Array): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(
    "aes-256-gcm",
    purposeKeyOf(keys.key, PiiKeyPurpose.RootQueueSeal),
    iv,
  );
  cipher.setAAD(aadOf(site));
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
}

/** What a queue row keeps of a payload: its text, and the id of the codec it was compressed with (`undefined`: not compressed). */
export interface StoredQueuePayload {
  readonly text: string;
  readonly codecId: string | undefined;
}

/**
 * The text the queue row keeps for `payload` and the codec id it names: sealed under the current key, or plain JSON when the
 * application seals nothing; compressed first (`compress → encrypt`) when `codec` compresses and the JSON reaches its
 * `minBytes` and shrinks. The id is kept beside the text, in the clear, so a claim reads it without decoding (#1689).
 */
export async function storedQueuePayload(
  keys: SealKeys | undefined,
  site: RootQueueSite,
  payload: RootQueuePayload,
  codec?: PayloadCodec,
): Promise<StoredQueuePayload> {
  const json = Buffer.from(JSON.stringify(payload));
  // a payload no reader would expand is refused here, not queued to be refused by every worker that claims it (#1689)
  codec?.assertFits(json.byteLength);
  const stored =
    codec === undefined ? json : await codec.encode(json, { isBinary: keys !== undefined });
  return {
    text: keys === undefined ? Buffer.from(stored).toString() : sealedBytes(keys, site, stored),
    codecId: codec?.codecIdOf(stored),
  };
}

/** The text of `storedQueuePayload`: what the row's `payload` holds. */
export async function queuedPayloadOf(
  keys: SealKeys | undefined,
  site: RootQueueSite,
  payload: RootQueuePayload,
  codec?: PayloadCodec,
): Promise<string> {
  return (await storedQueuePayload(keys, site, payload, codec)).text;
}

/** The envelope a text holds, or `undefined` for a text that is none or a seal no key opens for this site. */
function parsedEnvelope(json: string): RootQueuePayload | undefined {
  try {
    const parsed = Envelope.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : undefined;
  } catch {
    // not JSON: no envelope
  }
  return undefined;
}

/** The bytes a seal holds, opened with the current key, then the previous one; `undefined` when no key opens it. */
function openedBytes(keys: SealKeys, site: RootQueueSite, stored: string): Buffer | undefined {
  const raw = Buffer.from(stored, "base64");
  const roots = keys.previousKey === undefined ? [keys.key] : [keys.key, keys.previousKey];
  for (const key of roots.map((root) => purposeKeyOf(root, PiiKeyPurpose.RootQueueSeal))) {
    try {
      // a text too short to hold an iv and a tag fails here too: no key opens it
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
      decipher.setAAD(aadOf(site));
      decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
      const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
      return Buffer.concat([decipher.update(body), decipher.final()]);
    } catch {
      // the other key, if any: the text is never in an error
    }
  }
  return undefined;
}

/** Whether `error` says a payload can never be read by this build: its codec has no decoder here, or it expands past the limit. */
export const isUndecodable = (
  error: unknown,
): error is StoreError.UnknownCompressionCodec | StoreError.PayloadTooLarge =>
  error instanceof StoreError.UnknownCompressionCodec ||
  error instanceof StoreError.PayloadTooLarge;

/** The envelope bytes that may be a compression envelope hold, expanded by `codec`; `undefined` for corrupt compressed bytes. */
async function expandedEnvelope(
  codec: PayloadCodec,
  bytes: Uint8Array,
): Promise<RootQueuePayload | undefined> {
  try {
    return parsedEnvelope(Buffer.from(await codec.decode(bytes)).toString("utf8"));
  } catch (error) {
    // corrupt bytes or a lying size: this row is refused. An unknown codec or a payload past `maxDecompressedBytes` is the
    // application's own setting (`additionalDecoders`, the limit): it surfaces to the worker, which ends the root (#1689,
    // `unreadableFor`) — a limit refusal at once, an unknown codec once the row has waited `unknownCodecWait` since it was queued.
    // Nothing keeps the row queued for a fixed build: roll decoders and raised limits out before the rows that need them
    if (error instanceof StoreError.UnreadableRecord) return undefined;
    throw error;
  }
}

/**
 * The payload a queue row's text holds for `site`: opened with the current key, then the previous one; a plain JSON text
 * only when the application seals nothing; expanded when it is a compression envelope (any codec `codec` knows). `undefined`
 * when no key opens it — lost, rotated out, or moved to another row (the AAD differs) — the text is no envelope, or its
 * compressed bytes are corrupt: the caller refuses the row, never guesses. A codec the application has no decoder for, or a
 * payload past its `maxDecompressedBytes`, throws its `StoreError` (`isUndecodable`): the worker ends such a root failed, once.
 */
export async function openedQueuedPayload(
  keys: SealKeys | undefined,
  site: RootQueueSite,
  stored: string,
  codec?: PayloadCodec,
): Promise<RootQueuePayload | undefined> {
  // with keys configured a plain text is a downgrade (anyone with store write access could inject an input and contexts):
  // it is no seal, so no key opens it — refused, like a seal moved to another row
  const bytes = keys === undefined ? Buffer.from(stored) : openedBytes(keys, site, stored);
  if (bytes === undefined) return undefined;
  // an unsealed text that is no envelope reads as itself and fails the JSON parse
  return codec === undefined
    ? parsedEnvelope(bytes.toString("utf8"))
    : await expandedEnvelope(codec, bytes);
}
