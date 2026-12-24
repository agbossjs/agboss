import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ActorRewriteRecord } from "./execution-erasure.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import { PiiKeyPurpose, purposeDigestOf, purposeKeyOf } from "../pii/key-hierarchy.js";

/**
 * The keys of an actor's anonymisation (#1471, #1453 decisions 118 and 122). The root is the application's
 * dedicated `@DatabaseStorage({ anonymisationSecret })` when it names one, else its `piiSecret`; none of them is no
 * anonymisation (fail closed: never a key made up by the instance). Every value is the HMAC of a JSON array
 * `[domain, tenantId, text]` under the key of `PiiKeyPurpose.ActorAnonymisation`: the array is an unambiguous frame
 * (`["a", "b:c"]` is never `["a:b", "c"]`), the domain keeps what is shown (a pseudonym) apart from what is
 * looked up by (a hash), and the tenant keeps one person's pseudonyms of two tenants unlinkable. During a rotation
 * the previous root is probed too, so a pseudonym once given is reused and a lookup finds what the old key wrote.
 */

/** The roots an anonymisation works under. */
export interface ActorKeyRoots {
  readonly key: string;
  readonly previousKey?: string | undefined;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;
const PSEUDONYM_HEX = 32;

/** The three domains of the HMAC input: what an id is looked up by, what replaces it, what replaces its organisation. */
enum Domain {
  Lookup = "actor-lookup",
  Pseudonym = "actor-pseudonym",
  Org = "actor-org",
  /** What says a root is held, whoever asks: the same for every tenant and actor. */
  KeyCheck = "actor-key-check",
}

const digestOf = (root: string, domain: Domain, tenantId: string, text: string): string =>
  purposeDigestOf(root, PiiKeyPurpose.ActorAnonymisation, JSON.stringify([domain, tenantId, text]));

/** What an anonymisation derives from its roots: hashes, pseudonyms, the seal of a job's actor id. */
export class ActorKeyring {
  readonly #roots: ActorKeyRoots;

  constructor(roots: ActorKeyRoots) {
    this.#roots = roots;
  }

  /** The roots held: the current one first, then the previous one when the application rotates. */
  #held(): readonly [string, ...string[]] {
    const { key, previousKey } = this.#roots;
    return [key, ...(previousKey === undefined ? [] : [previousKey])];
  }

  /** `lookupHash` of the tenant's actor under the current root first, then the previous one when the application rotates. */
  lookupHashesOf(tenantId: string, actorId: string): readonly string[] {
    return this.#held().map((root) => digestOf(root, Domain.Lookup, tenantId, actorId));
  }

  /** The key check of each root held (the current one's first): a value that says a root is the one a rewrite was written under. */
  keyChecks(): readonly string[] {
    return this.#held().map((root) => digestOf(root, Domain.KeyCheck, "", ""));
  }

  /** The rewrite of an actor under every root held: the same pseudonym and flag, each under its own lookup hash. */
  rewritesOf(
    tenantId: string,
    actorId: string,
    given: Pick<ActorRewriteRecord, "pseudonym" | "anonymiseOrgId">,
  ): readonly [ActorRewriteRecord, ...ActorRewriteRecord[]] {
    const keyChecks = this.keyChecks();
    const record = (root: string): ActorRewriteRecord => ({
      lookupHash: digestOf(root, Domain.Lookup, tenantId, actorId),
      // never `...given`: a caller that passes a whole record would put its one hash and key checks over every root's
      pseudonym: given.pseudonym,
      anonymiseOrgId: given.anonymiseOrgId,
      keyChecks,
    });
    const [current, ...previous] = this.#held();
    return [record(current), ...previous.map(record)];
  }

  /** The pseudonym a new request gives an actor of a tenant: a prefix no application's id is likely to carry and a hash's head. */
  pseudonymOf(tenantId: string, actorId: string): string {
    return `anon:${digestOf(this.#roots.key, Domain.Pseudonym, tenantId, actorId).slice(0, PSEUDONYM_HEX)}`;
  }

  /** The pseudonym of an organisation (`anonymiseOrgId`): the same one-way function over the organisation's id. */
  orgPseudonymOf(tenantId: string, orgId: string): string {
    return `anon-org:${digestOf(this.#roots.key, Domain.Org, tenantId, orgId).slice(0, PSEUDONYM_HEX)}`;
  }

  /** Seals an actor id for the time a job runs: `iv | ciphertext | tag`, base64, under the job-seal key. */
  seal(actorId: string, jobId: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(
      "aes-256-gcm",
      purposeKeyOf(this.#roots.key, PiiKeyPurpose.ErasureJobSeal),
      iv,
    );
    cipher.setAAD(Buffer.from(jobId));
    const body = Buffer.concat([cipher.update(actorId), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
  }

  /** The id a job sealed, or `undefined` when neither the current nor the previous root opens it. */
  unseal(sealed: string, jobId: string): string | undefined {
    const raw = Buffer.from(sealed, "base64");
    for (const root of this.#held()) {
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          purposeKeyOf(root, PiiKeyPurpose.ErasureJobSeal),
          raw.subarray(0, IV_BYTES),
        );
        decipher.setAAD(Buffer.from(jobId));
        decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
        return Buffer.concat([
          decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        // this root does not open it (or it is no seal): the next one tries
      }
    }
    return undefined;
  }
}

/**
 * Who acted, as a row of the audit log names them (#1621, #1843): no erasure reaches that log, so it holds the
 * tenant's pseudonyms of the actor and of their organisation, never the ids. They are what an anonymisation under
 * the same key puts in the actor's place, so the two still match. Without a key — neither `anonymisationSecret`
 * nor `piiSecret` — nobody is named.
 */
export function auditActorOf(
  keyring: Pick<ActorKeyring, "pseudonymOf" | "orgPseudonymOf"> | undefined,
  tenantId: string,
  actor: PauseActor | undefined,
): PauseActor | undefined {
  if (keyring === undefined || actor === undefined) return undefined;
  const id = keyring.pseudonymOf(tenantId, actor.id);
  return actor.orgId === undefined
    ? { id }
    : { id, orgId: keyring.orgPseudonymOf(tenantId, actor.orgId) };
}
