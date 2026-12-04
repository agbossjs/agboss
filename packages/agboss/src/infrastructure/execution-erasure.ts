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
}

/** What a new erasure request is made of. */
export interface ErasureOpen {
  readonly jobId: string;
  readonly selector: ErasureSelector;
  readonly options: string;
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
