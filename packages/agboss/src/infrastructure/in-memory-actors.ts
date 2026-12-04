import { ActorGuard, type RewriteBook, type RewriteRow } from "../core/actors/actor-guard.js";
import type { ActorKeyring } from "./actor-keys.js";
import type { ActorRewriteRecord } from "./execution-erasure.js";

/**
 * The rewrite table of an in-memory store (#1471): the anonymised actors of each tenant by lookup hash, and the key
 * the write guard works under. In memory the actors of a row are found by scanning (nothing indexes them): the stores
 * that hold actors walk their own rows.
 */
export class InMemoryActors implements RewriteBook {
  readonly #rewrites = new Map<string, Map<string, ActorRewriteRecord>>();
  keyring: ActorKeyring | undefined;
  readonly guard = new ActorGuard(this, () => this.keyring);

  hasAny(tenantId: string): boolean {
    return (this.#rewrites.get(tenantId)?.size ?? 0) > 0;
  }

  hasUnreadable(tenantId: string, keyChecks: readonly string[]): boolean {
    return [...(this.#rewrites.get(tenantId)?.values() ?? [])].some(
      (rewrite) => !rewrite.keyChecks.some((check) => keyChecks.includes(check)),
    );
  }

  rewriteOf(tenantId: string, lookupHashes: readonly string[]): RewriteRow | undefined {
    return this.recordOf(tenantId, lookupHashes);
  }

  /** The rewrite under the first of the hashes that has one. */
  recordOf(tenantId: string, lookupHashes: readonly string[]): ActorRewriteRecord | undefined {
    const book = this.#rewrites.get(tenantId);
    for (const hash of lookupHashes) {
      const found = book?.get(hash);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /**
   * Records an actor's rewrite under every key the writer holds: a pseudonym once given is kept, the organisation's
   * flag only ever rises, the key checks are the writer's latest.
   */
  record(tenantId: string, rewrites: readonly ActorRewriteRecord[]): void {
    const book = this.#rewrites.get(tenantId) ?? new Map<string, ActorRewriteRecord>();
    for (const rewrite of rewrites) {
      const kept = book.get(rewrite.lookupHash);
      book.set(rewrite.lookupHash, {
        ...rewrite,
        pseudonym: kept?.pseudonym ?? rewrite.pseudonym,
        anonymiseOrgId: (kept?.anonymiseOrgId ?? false) || rewrite.anonymiseOrgId,
      });
    }
    this.#rewrites.set(tenantId, book);
  }

  /** Drops a tenant's rewrites (its erasure). */
  forgetTenant(tenantId: string): number {
    const count = this.#rewrites.get(tenantId)?.size ?? 0;
    this.#rewrites.delete(tenantId);
    return count;
  }
}
