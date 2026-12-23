import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { StoreError } from "../core/error-families/store-errors.js";
import type { OutboundCallLeaseState } from "../infrastructure/execution-audit-log.repository.js";
import type { EffectKey } from "../infrastructure/fenced-effect.repository.js";
import {
  OutboundCallRepository,
  type OutboundCallClaim,
  type OutboundCallFailure,
  type OutboundCallIntent,
  type OutboundCallLease,
  type OutboundCallRecord,
  type OutboundCallState,
  type OutboundCallStatusQuery,
} from "../infrastructure/outbound-call.repository.js";
import { PiiKeyPurpose, purposeKeyOf } from "../pii/key-hierarchy.js";
import { envelopeOf, MARK, PLAIN, plainOf, unreadableCallOf } from "./outbound-call-envelope.js";
import type { Page } from "./page.js";
import { CheckpointUnsealError, UnsealReason, type SealKeys } from "./sealed-checkpointer.js";
import { fronts } from "./store-call-bound.js";

/** What a sealed text is bound to: its call's row, and which of its texts it is. */
interface SealSite extends Pick<
  OutboundCallRecord,
  "tenantId" | "rootExecutionId" | "name" | "idempotencyKey"
> {
  readonly part: "request" | "result" | "failure";
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The site as JSON, so no two sites read as one text. */
const aadOf = (site: SealSite): Buffer =>
  Buffer.from(
    JSON.stringify([
      site.tenantId,
      site.rootExecutionId,
      site.name,
      site.idempotencyKey,
      site.part,
    ]),
  );

const refused = (site: SealSite, reason: UnsealReason): CheckpointUnsealError =>
  new CheckpointUnsealError({
    reason,
    subject: "an outbound call",
    // what could not be opened, by name: never its text, never a key
    cause: new StoreError.UnreadableRecord({ record: "outbound call record", fields: site.part }),
  });

/**
 * The application's outbound calls sealed at rest (#1763): with a `piiSecret` each call's `request`, `result` and
 * `failure.message` — an error's text often quotes the request — are AES-256-GCM under the key derived for them (`PiiKeyPurpose.OutboundCallSeal`), bound to the call's tenant, tree,
 * name and idempotency key, before they reach the store — any `OutboundCallRepository`, which keeps them in the text columns it has. They
 * are opened on every read, with the current key, then the previous one. A plain text (a call recorded before they
 * were sealed) reads as it is; an envelope neither key opens — or, with no `piiSecret` any more, any envelope — is never
 * handed on as if it were the call's request, result or error: `findByKey`, which decides whether a call is made, throws
 * a `CheckpointUnsealError`; a listing marks that row `unreadable` and shows the others.
 */
export class SealingOutboundCallsRepository extends OutboundCallRepository {
  /** The keys a read tries, the one a write seals under first; none: nothing is sealed. */
  readonly #keys: readonly Buffer[];

  constructor(
    readonly calls: OutboundCallRepository,
    keys: SealKeys | undefined,
  ) {
    super();
    const roots = keys === undefined ? [] : [keys.key, keys.previousKey];
    this.#keys = roots
      .filter((root) => root !== undefined)
      .map((root) => purposeKeyOf(root, PiiKeyPurpose.OutboundCallSeal));
    // an erasure, its data map and the file's scrub are the store's own (`targetOf`)
    fronts(this, calls);
  }

  ping(): Promise<void> {
    return this.calls.ping();
  }

  async findByKey(key: EffectKey): Promise<OutboundCallRecord | undefined> {
    const found = await this.calls.findByKey(key);
    return found === undefined ? undefined : this.#opened(found);
  }

  async saveIfAbsent(key: EffectKey, intent: OutboundCallIntent): Promise<boolean> {
    const { tenantId, name } = key;
    const site: SealSite = {
      tenantId,
      rootExecutionId: intent.rootExecutionId,
      name,
      idempotencyKey: intent.idempotencyKey,
      part: "request",
    };
    return this.calls.saveIfAbsent(key, { ...intent, request: this.#sealed(site, intent.request) });
  }

  markPending(
    key: EffectKey,
    expected: OutboundCallState,
    claim: OutboundCallClaim,
  ): Promise<boolean> {
    return this.calls.markPending(key, expected, claim);
  }

  async markCompleted(
    key: EffectKey,
    attemptOwner: string,
    result: string,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const sealed = await this.#sealedEnd(key, "result", result);
    if (sealed === undefined) return false;
    return this.calls.markCompleted(key, attemptOwner, sealed, expiresAt);
  }

  async markFailed(
    key: EffectKey,
    attemptOwner: string,
    failure: OutboundCallFailure,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const message = await this.#sealedEnd(key, "failure", failure.message);
    if (message === undefined) return false;
    return this.calls.markFailed(key, attemptOwner, { ...failure, message }, expiresAt);
  }

  async findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly OutboundCallRecord[]> {
    const found = await this.calls.findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId);
    return found.map((record) => this.#listed(record));
  }

  async findAllByTenantIdAndStatus(
    query: OutboundCallStatusQuery,
  ): Promise<Page<OutboundCallRecord>> {
    const page = await this.calls.findAllByTenantIdAndStatus(query);
    return { ...page, items: page.items.map((record) => this.#listed(record)) };
  }

  deleteExpired(now: Date): Promise<number> {
    return this.calls.deleteExpired(now);
  }

  leaseStateOf(lease: OutboundCallLease): Promise<OutboundCallLeaseState> {
    return this.calls.leaseStateOf(lease);
  }

  /**
   * What an attempt ended with, sealed; `undefined` when no call is recorded under `key`. It is bound to the tree of the
   * row, which under a business key another execution may have recorded: read first. A row's tree never changes, and an
   * attempt is owned in one row only, so the store's compare-and-set still decides.
   */
  async #sealedEnd(
    key: EffectKey,
    part: SealSite["part"],
    text: string,
  ): Promise<string | undefined> {
    if (this.#keys.length === 0) return plainOf(text);
    const found = await this.calls.findByKey(key);
    return found === undefined ? undefined : this.#sealed({ ...found, part }, text);
  }

  #sealed(site: SealSite, text: string): string {
    const [current] = this.#keys;
    if (current === undefined) return plainOf(text);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", current, iv);
    cipher.setAAD(aadOf(site));
    const sealed = Buffer.concat([iv, cipher.update(text), cipher.final(), cipher.getAuthTag()]);
    return JSON.stringify({ [MARK]: 1, d: sealed.toString("base64") });
  }

  /** A row of a listing: one that no key opens hides no other from an operator. */
  #listed(record: OutboundCallRecord): OutboundCallRecord {
    try {
      return this.#opened(record);
    } catch (error) {
      if (error instanceof CheckpointUnsealError) return unreadableCallOf(record);
      throw error;
    }
  }

  #opened(record: OutboundCallRecord): OutboundCallRecord {
    const { request, result, failure } = record;
    return {
      ...record,
      request: this.#open({ ...record, part: "request" }, request),
      ...(result === undefined
        ? {}
        : { result: this.#open({ ...record, part: "result" }, result) }),
      ...(failure === undefined
        ? {}
        : {
            failure: {
              ...failure,
              message: this.#open({ ...record, part: "failure" }, failure.message),
            },
          }),
    };
  }

  #open(site: SealSite, stored: string): string {
    const envelope = envelopeOf(stored);
    if (envelope === undefined) return stored;
    const plain: unknown = Reflect.get(envelope, "plain");
    if (Reflect.get(envelope, MARK) === PLAIN && typeof plain === "string") return plain;
    const sealed: unknown = Reflect.get(envelope, "d");
    if (typeof sealed !== "string") throw refused(site, UnsealReason.Malformed);
    const raw = Buffer.from(sealed, "base64");
    for (const key of this.#keys) {
      try {
        // bytes too few to hold an iv and a tag fail here too: no key opens them
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES), {
          authTagLength: TAG_BYTES,
        });
        decipher.setAAD(aadOf(site));
        decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
        const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
      } catch {
        // the other key, if any: the text is never in an error
      }
    }
    throw refused(site, UnsealReason.KeyLost);
  }
}
