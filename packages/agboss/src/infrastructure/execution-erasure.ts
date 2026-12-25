import type { ActorKeyring } from "./actor-keys.js";

/**
 * What a lease store keeps of an erasure (#1471, ADR-0037): the durable job of one request, the block
 * it holds while it runs, and the trees a selector reaches. A selector names a person's data by key —
 * a tenant, an owner of a tenant, a thread of a tenant — or, for an anonymisation, an actor. Ids only:
 * the job's `state` is the engine's own JSON of counts and opaque ids, never a payload.
 */

/** What an erasure request selects by. */
export enum ErasureKind {
  Tenant = "tenant",
  Owner = "owner",
  Thread = "thread",
  /** Anonymises an actor's identity in the actor-bearing stores; never blocks a start, never deletes. */
  Actor = "actor",
}

/** The keys that erase: a whole tenant, one owner of it, one thread of it. */
export type ErasureScope =
  | { readonly kind: ErasureKind.Tenant; readonly tenantId: string }
  | { readonly kind: ErasureKind.Owner; readonly tenantId: string; readonly ownerId: string }
  | { readonly kind: ErasureKind.Thread; readonly tenantId: string; readonly threadId: string };

/**
 * A request's selector: a scope, or an actor of a tenant — named by the one-way hash of its id
 * (`HMAC(anonymisationKey, actorId)`), never by the id, so no job row keeps the identity it erases.
 */
export type ErasureSelector =
  | ErasureScope
  | { readonly kind: ErasureKind.Actor; readonly tenantId: string; readonly lookupHash: string };

/** Where a request is: blocked and cancelling, erasing by the data map, done, or called off while still blocked. */
export enum ErasureStatus {
  /** The block is set; live trees are cancelled and their undos drain (phase 1). */
  Blocked = "blocked",
  /** Every tree in scope carries `erased_at` and the stores execute their map actions (phase 2). */
  Erasing = "erasing",
  /** Everything ran; the block is released and the report is final. */
  Completed = "completed",
  /** Called off in phase 1 (`cancelErasure`): the block is released, nothing was erased, the job is over. */
  Cancelled = "cancelled",
}

/** Whether a request still has work (and holds its block): neither completed nor called off. */
export const isUnfinishedErasure = (status: ErasureStatus): boolean =>
  status !== ErasureStatus.Completed && status !== ErasureStatus.Cancelled;

/**
 * What `cancelErasure` found (#1453 decision 116): a request still in phase 1 is cancelled; one in phase 2
 * or completed is refused (its status says which); an id nobody opened is unknown. Asking again for a
 * cancelled request is the same `cancelled`.
 */
export type ErasureCancelOutcome =
  | { readonly kind: "cancelled"; readonly job: ErasureJob }
  | { readonly kind: "refused"; readonly status: ErasureStatus }
  | { readonly kind: "unknown" };

/** One request, as its row says. */
export interface ErasureJob {
  readonly jobId: string;
  readonly selector: ErasureSelector;
  readonly status: ErasureStatus;
  /** The request's options as the engine wrote them (JSON; no payload). */
  readonly options: string;
  /** What the engine has done so far (JSON of counts and opaque ids); the final report once completed. */
  readonly state: string;
  readonly createdAt: number;
  /** The runner's epoch: raised by every claim, so a stale runner's writes are refused. */
  readonly epoch: number;
  /**
   * The actor id of an actor job, sealed (AEAD, #1453 decision 118) for as long as the job runs: what a runner that
   * takes the job over opens to go on. Wiped in the transaction that completes or cancels the job; absent for
   * any other selector.
   */
  readonly sealedActorId?: string | undefined;
}

/** The job with its sealed actor id wiped: what a completed or called-off job keeps. */
export function withoutSeal(job: ErasureJob): ErasureJob {
  const { sealedActorId, ...rest } = job;
  return sealedActorId === undefined ? job : rest;
}

/** Whether an unfinished job is the request's: the same selector (an actor's: under any of its lookup hashes). */
export function isRequestedJob(job: ErasureJob, request: ErasureOpen): boolean {
  const { actor } = request;
  // an actor's request is the job of any of its hashes (the key may have rotated); another's, the job of its selector
  const keys =
    actor === undefined
      ? [selectorKeyOf(request.selector)]
      : lookupHashesOfOpen(actor).map((lookupHash) =>
          selectorKeyOf({
            kind: ErasureKind.Actor,
            tenantId: request.selector.tenantId,
            lookupHash,
          }),
        );
  return keys.includes(selectorKeyOf(job.selector));
}

/** An anonymised actor of a tenant, as the rewrite table keeps it: by the one-way lookup hash, never by the id. */
export interface ActorRewriteRecord {
  readonly lookupHash: string;
  readonly pseudonym: string;
  /** Whether the actor's organisation is replaced too (`anonymiseOrgId`). */
  readonly anonymiseOrgId: boolean;
  /**
   * The key checks of every key the writer held (the current root's and the previous one's): what a later instance
   * tells by whether any key it holds is one of them (#1471, Decision 122). A rewrite none of whose checks is
   * among an instance's keys is one that instance cannot look an actor up by.
   */
  readonly keyChecks: readonly string[];
}

/**
 * What an actor request records when it opens: the actor sealed for the job, and its rewrite under every key the
 * instance holds (the current root's lookup hash first, then the previous one's, #1471): an instance still on the old
 * key reads the same rewrite, so a rotation never leaves it guarding blind.
 */
export interface ActorOpen {
  /** The actor id, sealed under the job's id. */
  readonly sealedActorId: string;
  /** What the write guard replaces the actor with from now on: one record per key, the same pseudonym in each. */
  readonly rewrites: readonly [ActorRewriteRecord, ...ActorRewriteRecord[]];
}

/** The lookup hashes of an actor request: an unfinished job under any is the same job. */
export const lookupHashesOfOpen = (actor: ActorOpen): readonly string[] =>
  actor.rewrites.map((rewrite) => rewrite.lookupHash);

/** What a new erasure request is made of. */
export interface ErasureOpen {
  readonly jobId: string;
  readonly selector: ErasureSelector;
  readonly options: string;
  /** An actor request's seal and rewrite, written with the job in one transaction; absent for the other selectors. */
  readonly actor?: ActorOpen | undefined;
}

/** A tree a selector reaches: its keys as its fence row carries them. */
export interface ScopedTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly threadId?: string | undefined;
  readonly ownerId?: string | undefined;
  readonly isCancelRequested: boolean;
  readonly isErased: boolean;
}

/** A page of the trees of a scope, ordered by root execution id; `next` is the `after` of the next page. */
export interface ScopedTreePage {
  readonly items: readonly ScopedTree[];
  readonly next?: string | undefined;
}

/** The keys a start carries: where an erasure block is looked for. */
export interface StartKeys {
  readonly tenantId: string;
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
}

/** The tree a derived row — a sticky pin, a shadow — is written for (#1665): an erasure that covers it refuses the row. */
export interface SourceTree extends StartKeys {
  readonly rootExecutionId: string;
}

/**
 * The text of a selector's block: one active block per tenant, owner or thread. An owner and a
 * thread are in separate namespaces of one tenant.
 */
export function blockKeyOf(scope: ErasureScope): string {
  return JSON.stringify([
    scope.tenantId,
    scope.kind,
    scope.kind === ErasureKind.Owner ? scope.ownerId : "",
    scope.kind === ErasureKind.Thread ? scope.threadId : "",
  ]);
}

/** The selector's identity: what two requests for the same data share (one active job each). */
export function selectorKeyOf(selector: ErasureSelector): string {
  return selector.kind === ErasureKind.Actor
    ? JSON.stringify([selector.tenantId, selector.kind, selector.lookupHash])
    : blockKeyOf(selector);
}

/** Whether `scope`'s block refuses a start with these keys. */
export function blocksStart(scope: ErasureScope, start: StartKeys): boolean {
  if (scope.tenantId !== start.tenantId) return false;
  if (scope.kind === ErasureKind.Tenant) return true;
  if (scope.kind === ErasureKind.Owner) return start.ownerId === scope.ownerId;
  return start.threadId === scope.threadId;
}

/** Whether a tree with these keys is in `scope`. */
export function scopeHas(
  scope: ErasureScope,
  tree: { readonly tenantId: string; readonly ownerId?: string; readonly threadId?: string },
): boolean {
  return blocksStart(scope, tree);
}

/**
 * What a store erases (#1471): the scope, by its keys. A store selects its own rows by the
 * keys its data map declares; the trees and threads a scope reaches are resolved from the lease
 * store's fence rows, which an erasure keeps, so a crashed erasure finds them again.
 */
export interface ErasureTarget {
  readonly scope: ErasureScope;
  /**
   * The roots and threads the scope reaches, for a store that cannot select them through the fence rows
   * (the in-memory stores): read from the lease store when asked, never held for a store that does not.
   */
  readonly keys: () => Promise<{
    readonly roots: readonly string[];
    readonly threads: readonly string[];
  }>;
}

/** What one store did, by collection of its data map. */
export interface StoreErasure {
  /** Rows deleted. */
  readonly erased: Readonly<Record<string, number>>;
  /** Rows kept with their key or mark and their payload nulled. */
  readonly tombstoned: Readonly<Record<string, number>>;
  /** Rows kept with a free-text field cleared. */
  readonly cleared: Readonly<Record<string, number>>;
  /** Collections the scope's keys cannot select (the report says so). */
  readonly notSelected: readonly string[];
}

/** A store that executes its data map's actions for an erasure (#1471). */
export interface ErasableStore {
  eraseData(target: ErasureTarget): Promise<StoreErasure>;
}

/** Whether `store` executes erasure. */
export const isErasable = (store: unknown): store is ErasableStore =>
  typeof store === "object" &&
  store !== null &&
  typeof Reflect.get(store, "eraseData") === "function";

/**
 * What an anonymisation asks of a store (#1471, #1453 decisions 118 and 122): the actor's id replaced by its
 * pseudonym — and its organisation's, when asked — everywhere the store names it as an actor (the `actorColumns`
 * of its data map): only `actor.id` and `assignees`, never a payload. The rewrite is the one the write guard
 * applies; the store records it before it rewrites a row, so a write that comes after never brings the id back.
 */
export interface ActorAnonymisation {
  readonly tenantId: string;
  readonly actorId: string;
  /** The tenant's key ring: it makes an organisation's pseudonym. */
  readonly keyring: ActorKeyring;
  readonly rewrite: ActorRewriteRecord;
}

/** A store that anonymises an actor: the rows it rewrote, by collection of its data map. Idempotent. */
export interface AnonymisableStore {
  anonymiseActor(request: ActorAnonymisation): Promise<Readonly<Record<string, number>>>;
}

/** Whether `store` anonymises an actor. */
export const isAnonymisable = (store: unknown): store is AnonymisableStore =>
  typeof store === "object" &&
  store !== null &&
  typeof Reflect.get(store, "anonymiseActor") === "function";

/** An open pause that names an actor: its id, and whether the actor is the one assignee (nobody else may answer it). */
export interface ActorOpenPause {
  readonly pauseId: string;
  readonly isSoleAssignee: boolean;
}

/** The pause store's read for an actor request: the pending pauses assigned to the actor. */
export interface ActorPauseSource {
  openPausesOf(tenantId: string, actorId: string): Promise<readonly ActorOpenPause[]>;
}

/** Whether `store` tells the open pauses an actor is assigned to. */
export const isActorPauseSource = (store: unknown): store is ActorPauseSource =>
  typeof store === "object" &&
  store !== null &&
  typeof Reflect.get(store, "openPausesOf") === "function";

/** What a try to clear a file of erased bytes found: the file, and whether it is now clean. */
export interface StorageScrub {
  readonly file: string;
  readonly isClean: boolean;
  /** Why the file itself could not be rewritten; absent when only its write-ahead log is not clean. */
  readonly rewriteProblem?: string | undefined;
}

/**
 * A store whose file can keep bytes of what was erased (#1471 AC7): `scrubStorage` rewrites the file when it owes that, then
 * checkpoints and truncates its write-ahead log. One try; the engine retries while it is not clean. With `erasure`, a request
 * that is about to complete asks: the file is rewritten once for it, also when the request found no row to erase, since a sweep
 * may have deleted its rows before. It is one object for all calls of the request; a retention sweep gives none.
 */
export interface ScrubbableStore {
  scrubStorage(asked?: { readonly erasure: object }): Promise<StorageScrub>;
}

/** Whether `store` scrubs its file. */
export const isScrubbable = (store: unknown): store is ScrubbableStore =>
  typeof store === "object" &&
  store !== null &&
  typeof Reflect.get(store, "scrubStorage") === "function";

/** A store whose write guard works under the application's key ring, bound when the application starts. */
export interface ActorKeyBound {
  bindActorKeyring(keyring: ActorKeyring | undefined): void;
}

/** Whether `store` takes a key ring. */
export const isActorKeyBound = (store: unknown): store is ActorKeyBound =>
  typeof store === "object" &&
  store !== null &&
  typeof Reflect.get(store, "bindActorKeyring") === "function";

/** A run the record store ties to a scope: its root execution id and the thread and owner its records name. */
export interface ReachedRun {
  readonly runId: string;
  readonly threadId: string;
  readonly ownerId?: string | undefined;
}

/**
 * A record store that tells which runs a scope reaches through its own thread and execution tables
 * (#1471): the trees whose fence row carries no owner or thread (a claim made before they were known) are
 * found here, never dropped. A page of at most `limit` runs, ordered by run id, after the cursor.
 */
export interface ErasureReach {
  reachOfScope(
    scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<{ readonly items: readonly ReachedRun[]; readonly next?: string | undefined }>;
}

/** Whether `store` tells which runs a scope reaches. */
export const isReaching = (store: unknown): store is ErasureReach =>
  typeof store === "object" &&
  store !== null &&
  typeof Reflect.get(store, "reachOfScope") === "function";

/** The keys an execution id is claimed with (#1471): the tree's owner, thread and (a child's) root. */
export interface TreeKeys {
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly rootExecutionId?: string | undefined;
}
