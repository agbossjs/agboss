import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import type { ExecutionContextValues } from "../flow/context/context-values.js";
import { PiiKeyPurpose, purposeKeyOf } from "../pii/key-hierarchy.js";
import type { SealKeys } from "./sealed-checkpointer.js";

/**
 * What a queued root keeps in `root_execution_queue.payload` (#1614, ADR-0045): the JSON envelope `{ input, contexts }` —
 * the validated start input with its inline files already offloaded, and the execution's checked context values, its
 * deadline and inbound mesh among them. With the application's `piiSecret` the envelope is sealed (AES-256-GCM under
 * `PiiKeyPurpose.RootQueueSeal`, AAD the row's tenant, execution, owner, thread, workflow and start), so a copy moved to another row does not open; without
 * one it is plain JSON. The envelope's own parser is not strict: a later field (`traceparent`, #1611) is read by the
 * build that knows it and ignored by one that does not, with no change to a row already queued.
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
}

/** The envelope as a reader takes it: an object with `input` and `contexts`, and whatever else a newer build adds. */
const Envelope = z.looseObject({
  input: z.unknown(),
  contexts: z.custom<ExecutionContextValues>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  ),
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

/** The text the queue row keeps for `payload`: sealed under the current key, or plain JSON when the application seals nothing. */
export function queuedPayloadOf(
  keys: SealKeys | undefined,
  site: RootQueueSite,
  payload: RootQueuePayload,
): string {
  const json = JSON.stringify(payload);
  if (keys === undefined) return json;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(
    "aes-256-gcm",
    purposeKeyOf(keys.key, PiiKeyPurpose.RootQueueSeal),
    iv,
  );
  cipher.setAAD(aadOf(site));
  const body = Buffer.concat([cipher.update(Buffer.from(json)), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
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

/**
 * The payload a queue row's text holds for `site`: opened with the current key, then the previous one; a plain JSON text
 * only when the application seals nothing. `undefined` when no key opens it — lost, rotated out, or moved to
 * another row (the AAD differs) — or the text is no envelope: the caller refuses the row, never guesses.
 */
export function openedQueuedPayload(
  keys: SealKeys | undefined,
  site: RootQueueSite,
  stored: string,
): RootQueuePayload | undefined {
  // JSON starts with `{`, a base64 seal never does; with keys configured a plain text is a downgrade (anyone with store
  // write access could inject an input and contexts): refused, like a seal no key opens
  if (stored.startsWith("{")) return keys === undefined ? parsedEnvelope(stored) : undefined;
  if (keys === undefined) return undefined;
  const raw = Buffer.from(stored, "base64");
  const roots = keys.previousKey === undefined ? [keys.key] : [keys.key, keys.previousKey];
  for (const key of roots.map((root) => purposeKeyOf(root, PiiKeyPurpose.RootQueueSeal))) {
    try {
      // a text too short to hold an iv and a tag fails here too: no key opens it
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
      decipher.setAAD(aadOf(site));
      decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
      const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
      return parsedEnvelope(
        Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"),
      );
    } catch {
      // the other key, if any: the text is never in an error
    }
  }
  return undefined;
}
