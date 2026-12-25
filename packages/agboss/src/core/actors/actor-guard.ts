import { ActorKeyMismatchError, ActorKeyMissingError } from "../erasure-errors.js";
import { ActorShape, rewrittenActors, type ActorMap } from "./actor-shapes.js";

/**
 * The write guard of the actor-bearing stores (#1471, #1453 decision 118): once an actor is anonymised, a write that
 * still names it — a run that was in flight, a retry — never puts the raw id back. The rewrite table says, by the
 * actor's lookup hash, which ids are anonymised, with the pseudonym that replaces each and whether the actor's
 * organisation goes too; the guard maps a value's actor ids through it. Both table (SQLite or in memory) and key are
 * given: the guard is the same rule over either.
 */

/** What the guard asks of the application's key ring (`ActorKeyring`): the lookup hashes of an id, and an organisation's pseudonym. */
export interface ActorGuardKeys {
  lookupHashesOf(tenantId: string, actorId: string): readonly string[];
  orgPseudonymOf(tenantId: string, orgId: string): string;
  /** The key checks of the roots held: what tells a rewrite was written under a key this instance has. */
  keyChecks(): readonly string[];
}

/** What the rewrite table keeps of one anonymised actor of a tenant. */
export interface RewriteRow {
  readonly pseudonym: string;
  readonly anonymiseOrgId: boolean;
}

/** The rewrite table of a store, as the guard reads it. */
export interface RewriteBook {
  /** Whether the tenant has any rewrite: a tenant that has none is never hashed for. */
  hasAny(tenantId: string): boolean;
  /** Whether a rewrite of the tenant was written without any of these key checks: this instance cannot look its actor up. */
  hasUnreadable(tenantId: string, keyChecks: readonly string[]): boolean;
  /** The rewrite under one of the hashes (the current key's first, then the previous one's). */
  rewriteOf(tenantId: string, lookupHashes: readonly string[]): RewriteRow | undefined;
}

/** Whether an id is a pseudonym an anonymisation gave (`ActorKeyring.pseudonymOf`): the actor it stands for is erased. */
export const isActorPseudonym = (id: string): boolean => /^anon:[0-9a-f]{32}$/.test(id);

/** The map of one actor's anonymisation: its id (and organisation) to the pseudonyms; every other id as it is. */
export function anonymisingMap(
  ring: ActorGuardKeys,
  tenantId: string,
  actor: { readonly id: string } & RewriteRow,
): ActorMap {
  return {
    id: (id) => (id === actor.id ? actor.pseudonym : id),
    // an actor already a pseudonym (an earlier request) still gets its organisation replaced when asked later
    org: (org, actorId) =>
      (actorId === actor.id || actorId === actor.pseudonym) &&
      actor.anonymiseOrgId &&
      !org.startsWith("anon-org:")
        ? ring.orgPseudonymOf(tenantId, org)
        : org,
    isErased: (id) => id === actor.id || id === actor.pseudonym,
  };
}

/** The map the guard applies: every id with a rewrite becomes its pseudonym (memoised for the call: one hash per id). */
function guardMap(ring: ActorGuardKeys, tenantId: string, book: RewriteBook): ActorMap {
  const seen = new Map<string, RewriteRow | undefined>();
  const rewriteOf = (id: string): RewriteRow | undefined => {
    if (!seen.has(id)) seen.set(id, book.rewriteOf(tenantId, ring.lookupHashesOf(tenantId, id)));
    return seen.get(id);
  };
  return {
    id: (id) => rewriteOf(id)?.pseudonym ?? id,
    org: (org, actorId) =>
      rewriteOf(actorId)?.anonymiseOrgId === true ? ring.orgPseudonymOf(tenantId, org) : org,
    // a pause that closes after its actor was erased names the pseudonym only
    isErased: (id) => isActorPseudonym(id) || rewriteOf(id) !== undefined,
  };
}

/** What a store guards its writes with: its rewrite table, and the key (read at each write: it is bound when the app starts). */
export class ActorGuard {
  constructor(
    private readonly book: RewriteBook,
    private readonly keyring: () => ActorGuardKeys | undefined,
  ) {}

  /** `value` of a stored shape with every anonymised actor replaced; the same value when the tenant has none. */
  value<TValue>(tenantId: string, shape: ActorShape, value: TValue): TValue {
    if (!this.book.hasAny(tenantId)) return value;
    const ring = this.keyring();
    if (ring === undefined) throw new ActorKeyMissingError();
    if (this.book.hasUnreadable(tenantId, ring.keyChecks())) throw new ActorKeyMismatchError();
    return rewrittenActors(shape, value, guardMap(ring, tenantId, this.book)) as TValue;
  }

  /** One actor id as a write keeps it (a mailbox's recipient). */
  id(tenantId: string, id: string): string {
    return this.value(tenantId, ActorShape.Transition, id);
  }
}
