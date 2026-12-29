import { ExecutionRecordStatus } from "./execution-record.repository.js";
import type {
  CodecBlocked,
  RefusedRoot,
  RootClaimCodecs,
  RootClaimEligibility,
} from "./root-claim.js";
import {
  type EndedOfVariant,
  type EnqueueRootOutcome,
  type QueuedOfVariant,
  type KeptRoot,
  type RootExecutionQueueCounts,
  type RunningRootPage,
  type SlotTaken,
} from "./root-queue-results.js";
import type { ChildExecutionQueueWatch } from "./child-queue-results.js";
import type { QueueClaimFairness } from "./tenant-fairness.js";
import type { ActiveTenantsPage, DemandQuery } from "./wake-demand.js";

export type { QueueClaimFairness };

export type {
  EndedOfVariant,
  EnqueueRootOutcome,
  KeptRoot,
  QueuedOfVariant,
  RootClaimEligibility,
  RootExecutionQueueCounts,
  RunningRootPage,
  SlotTaken,
};
export type { CodecBlocked, RefusedRoot, RootClaimCodecs, RootClaimEntry } from "./root-claim.js";

/** One queued root execution, as the queue keeps it (#1614, ADR-0045). */
export interface QueuedRootExecution {
  /** The tenant of its tree. */
  readonly tenantId: string;
  /** The root's own execution id, claimed in the lease store before the row is written. */
  readonly executionId: string;
  /** The thread it runs on. */
  readonly threadId: string;
  readonly ownerId?: string | undefined;
  /** The workflow's `name` whose start it is. */
  readonly workflow: string;
  /** The start's name. */
  readonly start: string;
  /**
   * `Queued` → `Running` (claimed) → `Paused` (rests at a pause) or `Answered` / `Failed` / `Cancelled`. `Paused` with no `endedAt` is
   * a root that never began, parked by `app.pause` (#1890): it goes back to `Queued`.
   */
  readonly status: ExecutionRecordStatus;
  /**
   * JSON (or AEAD ciphertext when `piiSecret` is configured, AAD `${tenantId}:${executionId}`) of
   * `{ input, contexts, deadlineAt?, inboundMesh?, traceparent? }`; `null` once an erasure tombstoned the row, and for a paused
   * root past the retention of its row.
   */
  readonly payload: string | null;
  /** The tenant's weight in a `TenantWeighted` claim (#1616): its `TenantContext.weight` when queued, kept in the row; `1` by default. */
  readonly tenantWeight: number;
  /**
   * Whether the claimed row only waits for its remote children (#1616, `markWaitingForChildren`): it is then not at work and takes no
   * place under `maxConcurrentPerTenant`. Set by the worker that moves it, cleared by every claim, requeue and end.
   */
  readonly isWaiting?: boolean | undefined;
  /** The lease token of the row's last mark (#1616), kept while the row lives: a call under a lower one changes nothing. */
  readonly waitingToken?: number | undefined;
  /** What the fair claim charged the row's tenant (#1616), kept while the row is claimed: given back when the claim is put back. */
  readonly fairCharge?: number | undefined;
  readonly queuedAt: Date;
  /** The instance that claimed it (`applicationContext.instanceId`). */
  readonly instanceId?: string | undefined;
  readonly claimedAt?: Date | undefined;
  readonly endedAt?: Date | undefined;
  /** The build that queued it (#1465): its `buildId`, the hash of its resume snapshot, its rank. */
  readonly buildId?: string | undefined;
  readonly snapshotHash?: string | undefined;
  readonly buildSequence?: number | undefined;
  /**
   * The id of the compression codec the payload was written with (#1689), kept beside it in the clear — never inside the seal —
   * so a claim can tell without decoding whether this worker can read it; `undefined` when the payload is not compressed.
   */
  readonly payloadCodec?: string | undefined;
  /** The digest of the business key (#825) under the current idempotency secret. */
  readonly idempotencyKeyDigest?: string | undefined;
  /** The same digest under the previous secret, during a rotation: matched, never stored. */
  readonly previousKeyDigest?: string | undefined;
  /** The fingerprint of `(workflow, start, input)` under the current secret. */
  readonly fingerprint?: string | undefined;
  readonly previousFingerprint?: string | undefined;
  /** When the business key stops replaying; `null` = never. */
  readonly idempotencyExpiresAt?: Date | null | undefined;
  /** The slot of a `@Schedule` this root is the run of (#1615): of two roots of one key, whoever their tenants are, one is queued. */
  readonly scheduleSlotKey?: string | undefined;
  /** Until when, by the store's time, the root may be queued: a save that comes later writes nothing (`late`). Compared, never stored. */
  readonly enqueueUntil?: Date | undefined;
  /** Optional `#1665` (`ADR-0048`) online experiment and canary build affinity fields. */
  readonly targetBuildId?: string | undefined;
  readonly targetProfile?: string | undefined;
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
  readonly isShadowDryRun?: boolean | undefined;
  /** The live root a shadow mirrors (`isShadowDryRun`, #1665): an erasure of that tree, or of its owner or thread, is the shadow's too. */
  readonly sourceExecutionId?: string | undefined;
  /** Set once an erasure tombstoned the row: its payload is gone, its key still refuses a replay. */
  readonly erased?: boolean | undefined;
}

/**
 * Whose queued roots of a thread a call reaches (#1609). A root is queued before its thread is there, so a thread id alone names
 * nobody's roots: roots of two owners, or of two workflows, may wait on one id. A store compares every field in its statement.
 */
export interface QueuedRootsOfThread {
  readonly tenantId: string;
  readonly threadId: string;
  /** The rows' `workflow`: a row of another workflow on the same thread id is never in the answer, and never changed. */
  readonly workflow: string;
  /** The rows' `ownerId`, compared as it is: `undefined` is the rows of no owner, never every owner's. */
  readonly ownerId: string | undefined;
  /** An audited operator's call (#1624): the owner is not compared. The tenant, the thread and the workflow are. */
  readonly anyOwner?: true | undefined;
}

/**
 * Infrastructure (#1614, ADR-0045): the durable queue of root executions accepted by `app.enqueue`. An `Ingress` or
 * `Api` instance writes a row and answers at once; any `Worker` (or `All`) instance with a free step slot claims the
 * longest-waiting row — atomically, so of two instances exactly one gets it — and runs it under the tree's lease.
 * Keyed by `(tenantId, executionId)`; with a business key, also by `(tenantId, idempotencyKeyDigest)`. It lives in
 * `@DatabaseStorage`, never in `@ClusterStorage`: an acknowledged `202 Accepted` root with no checkpoint must survive a
 * restart of a cache. Listed only in `@Application({ providers })`; the built-in default is in memory.
 */
export abstract class RootExecutionQueueRepository {
  /** Whether the store answers (#300): one fast round trip, never a scan. */
  abstract ping(): Promise<void>;
  /**
   * Saves a `Queued` root, in one atomic step. The first statement of its transaction is the ADR-0037 lock of the tree's fence
   * row, as `ExecutionRecordRepository.createThread` says it (#1609): the row seeded when absent, locked by its key alone, its
   * `erased_at` then tested — before any other lock. A root saved again under its own `(tenantId, executionId)`, keyed or not,
   * is `replayed` with the row that is there, whatever its status (`erased` for an erased one): never a second row and never a
   * unique-key error, two saves at once included — `app.enqueue` asks again this way when the answer of a save was lost. When the
   * row it met is withdrawn before it is read, the save is made again, a bounded number of times: it is never `erased`, for no
   * erasure took the row, and a save that loses every time rejects with `StoreError.Unavailable`. Else:
   * `erased` when its tree was erased (never written) or the row it would replay is an erased root's (never handed back), `ended` when the
   * root of this very id is over and has no row any more (#1689): its ended row (`deleteExpiredBefore`) or its lease was removed (`ended_token`) or its tree is being or was
   * collected (`fence_collected`), read under the lock the row is written under — a lease row that is free, released or ran out says
   * nothing, and neither refusal leaves a fence row that was not there —, `replayed` with the
   * earlier row when its business key (`idempotencyKeyDigest`, or `previousKeyDigest` of a rotation) is live and its
   * fingerprint is the same, `conflict` when the fingerprint differs, `slot-taken` when another root has its `scheduleSlotKey`
   * (named only to its own tenant, `erased` when that one is), `late` when the store's time has reached its `enqueueUntil` (read in the transaction, after its
   * locks), else `enqueued`. A key that ran out is no key.
   * A shadow (`sourceExecutionId`, #1665) is `erased` as well when its source's tree was erased or an unfinished erasure covers the
   * source's tenant, owner or thread; saved, it has the source's owner, and its own tree gets a fence row with that owner and the
   * thread — the claim of its execution id — so the next erasure finds it (`treesOfScope`). All of it in the one step.
   */
  abstract enqueue(root: QueuedRootExecution): Promise<EnqueueRootOutcome>;
  /** The root by its tenant and id; `undefined` when it is not (or no longer) kept. */
  abstract findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedRootExecution | undefined>;
  /**
   * Claims the longest-waiting `Queued` root for this instance: `Running`, with its `instanceId` and `claimedAt`.
   * A shadow execution (`isShadowDryRun`, #1665) is claimed only when no live root is that this call may take, the longest waiting shadow
   * first; `fairness` says nothing of it: it charges no tenant, moves no virtual time, adds no waiting share, takes no place under a cap
   * and is held back by none. Atomic: a root is claimed once. With `eligibility` (#1465 R11) it skips every row the claiming build may not start; with
   * `codecs` (#1689) every row whose payload codec the claimer cannot read, and the later rows of that row's thread; with `refused`
   * (#1609) every root it names, and the later rows of that root's thread while it is `Queued`. With
   * `fairness` (#1616) the tenant is chosen by its strategy instead of the longest wait, and a row whose tenant is at
   * `maxConcurrentPerTenant` (its roots and children at work, counted together: `markWaitingForChildren`) or in `excludeTenantIds` is
   * skipped — in the same atomic step, so a row the build or the cap skips never charges its tenant, and two claims at once never
   * take a tenant over its cap. A store that does so declares `static readonly claimsFairly = true`.
   */
  abstract claimNextQueued(
    eligibility?: RootClaimEligibility,
    codecs?: RootClaimCodecs,
    fairness?: QueueClaimFairness,
    refused?: readonly RefusedRoot[],
  ): Promise<QueuedRootExecution | undefined>;
  /**
   * The rows `claimNextQueued` skips for `codecs` (#1689): `count` of the `Queued` rows it passes over — the unread ones and the
   * later rows of their threads — and the oldest unread `rows`, at most `limit`, for the log. Optional: a store without it skips
   * nothing by codec, and the worker meets an unread row when it claims it.
   */
  codecBlocked?(codecs: RootClaimCodecs, limit: number): Promise<CodecBlocked>;
  /**
   * Queues a claimed root again (its worker could not take the tree's lease): only when it is still the claim made at `claimedAt`. What
   * a fair claim charged its tenant is given back in the same step (#1616).
   */
  abstract requeueIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
  ): Promise<boolean>;
  /**
   * Ends a claim whatever instance made it — the recovery sweep's: a worker died after it began the root and a sweep continued
   * the tree, so the claimer's own end never came. Only while the row is still the claim made at `claimedAt` (`Running`);
   * `false` when it is not. The row is `status`, ended now.
   */
  abstract completeIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    status: ExecutionRecordStatus,
  ): Promise<boolean>;
  /** Ends a root this instance claimed (`Running`, its `instanceId`); `false` when it is not this instance's running root. */
  abstract completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean>;
  /**
   * Withdraws one `Queued` or parked root, atomically: a claim and a withdrawal of one row never both win; `true` when this call withdrew
   * it. A row with a business key (a replay finds it) or a `scheduleSlotKey` (the slot stays taken, #1615) stays as a `Cancelled`
   * row with no payload, any other is removed, and in the same transaction its id learns that the root is over, as in
   * `deleteExpiredBefore`: a save of it that comes later is `ended`.
   */
  abstract withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean>;
  /**
   * The roots `roots` names — of a thread, a workflow and an owner — that are not over, `Queued`, parked and `Running` rows, in one read
   * (#1609): what a cancel asks before and after it withdraws them, each by its id. The filter is the statement's own. One read,
   * so a row a sweep puts back or a worker claims meanwhile is in it either way.
   */
  abstract findOpenByThread(roots: QueuedRootsOfThread): Promise<readonly QueuedRootExecution[]>;
  /**
   * Takes the business key from a root, whatever its status (#1609): the row stays as it is and replays nothing any more, so the
   * key is free for the next `enqueue` — as a key that ran out. For a root that was refused and can never run; idempotent, a
   * root that is not kept or holds no key is a no-op, and an erased one (its tombstone refuses the key) keeps it.
   */
  abstract releaseKey(tenantId: string, executionId: string): Promise<void>;
  /**
   * Releases the unstarted roots of an experiment to control (and drops its queued or parked shadow forks, each told over as by a withdrawal) when `#1665` aborts it; with
   * `variantId`, only that variant's — the healthy siblings stay pinned. Takes both `Queued` and parked (#1890) rows. A released row is a plain root: its
   * `targetBuildId`, `targetProfile`, `experimentId` and `variantId` are all cleared, so what it does is counted for no variant.
   * How many rows were released or dropped.
   */
  abstract releasePinnedBuildForExperiment(
    experimentId: string,
    variantId?: string,
  ): Promise<number>;
  /**
   * Releases, as `releasePinnedBuildForExperiment` does, the `Queued` roots pinned to the claiming build (`selfBuildId`) that were
   * queued before `queuedBefore` and whose `(snapshotHash, entryKey)` is not among `eligibility.entries` (#1665): the one build that
   * may claim them cannot start them, so they would wait for ever. How many were released or dropped.
   */
  abstract releaseUnstartablePins(
    eligibility: RootClaimEligibility,
    queuedBefore: Date,
  ): Promise<number>;
  /**
   * The `Queued` roots that belong to a variant, counted by experiment, variant, build, profile and shadow flag, in that order
   * (#1665): what a status, a metric and the experiments' monitor see of roots that wait for a worker of their own.
   */
  abstract queuedOfVariants(): Promise<readonly QueuedOfVariant[]>;
  /**
   * The live roots of an experiment that a worker claimed and that ended, counted by variant (`"control"` too) and by the clock hour of
   * their `endedAt`, in that order (#1665): what the experiments' monitor holds the reflection rollups against, so a run whose rollup never
   * came is unknown to it and not healthy. A shadow, an erased row, a root withdrawn before a claim, and one that rested at a pause
   * (`Paused`: its row says nothing of its end) are none of them. The monitor asks twice a minute: give it an index.
   */
  abstract endedOfExperiment(experimentId: string): Promise<readonly EndedOfVariant[]>;
  /**
   * Parks a root that never began (#1890, `app.pause`): `Paused`, with no `endedAt` and of no instance, so no claim takes it and it is
   * no demand, while a cancel, an erasure and a schedule's slot find it as they find a `Queued` one. In one step, and only a
   * `Queued` row — or, with `claimedAt`, the `Running` row that is still the claim made then, by the worker that holds the tree's
   * lease and has begun nothing. `false` when it is not that row (parked already included). `queuedAt` stays: it loses no place. A claim's
   * `fairCharge` goes back to its tenant in the same transaction, as `requeueIfClaimed` gives it back (#1616); a `Queued` row has none.
   */
  abstract parkByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    claimedAt?: Date,
  ): Promise<boolean>;
  /**
   * Queues a parked root again, where it was in the order; `false` when it is not parked. A store with `watchQueued` wakes the watches
   * here itself: nothing calls `notifyWorkAvailable` after it, and without the wake-up the root waits for a worker's next sweep.
   */
  abstract unparkByTenantIdAndExecutionId(tenantId: string, executionId: string): Promise<boolean>;
  /** The parked roots, a page at a time in key order: the sweep queues one whose tree is not paused any more. */
  abstract findParked(limit: number, after?: string): Promise<RunningRootPage>;
  /** The `Running` roots, a page at a time in key order: what the recovery sweep looks at for a claim whose worker died. */
  abstract findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage>;
  /**
   * Removes the ended rows that ended before `cutoff` and whose business key ran out by then, but for those of the roots `kept`
   * names: a schedule still has to learn that they were queued (#1615). How many went. First, in batches, it erases the rows of the
   * trees whose fence row has `erased_at`, whatever the cutoff and `kept` (`eraseData`'s rule: a row with a business key or a
   * `scheduleSlotKey` is tombstoned — a slot's keeps neither owner nor thread, and refuses every root of its slot until this sweep removes it —, any other deleted): an erasure run by an instance of an older release leaves them. They count, and a warning
   * says how many, with no data of whose they were. With the ended rows go, uncounted, the tenants' virtual times no claim
   * touched since `cutoff` and the system's virtual time has passed (#1616): they say nothing more.
   *
   * With an ended row goes, in the same transaction, the last chance that its root is queued again (#1689): the root's id row gets
   * `ended_token = ROW_SWEPT` where it has none, so `enqueue` answers `ended`; the record and the lease may go before or after. A root
   * that has no lease row (it was withdrawn before a worker took it) gets the store's time as the end of its lease on its fence row as
   * well, else no sweep would ever collect that row. The row
   * of a `Paused` root is no such row — its run goes on once it is answered —: it stays until the id says that the root is over, but
   * loses its payload and its business key at `cutoff`, as if it went: the run goes on from its checkpoint, never from the queue's payload.
   * Its owner and thread stay, so `eraseData` reaches it. It is not counted.
   */
  abstract deleteExpiredBefore(cutoff: Date, kept?: readonly KeptRoot[]): Promise<number>;
  /**
   * How many live roots are `Queued`, `Running` and parked (#1890) over every tenant, when the longest-waiting queued one was queued, and, apart, how many
   * shadows are queued (#1665: a scaler and a gauge of the backlog read live work alone): one round trip.
   */
  abstract countByStatus(): Promise<RootExecutionQueueCounts>;
  /**
   * The roots a worker is needed for (#786): the `Queued` ones, and the `Running` ones claimed a lease's length ago whose
   * record is missing or still `queued` — the claimer died before it began, and the sweep queues them again. With `buildId`,
   * those pinned to that build; with `primaryBuildId`, those pinned to it or to none. Optional until every store has it: `app.readClusterDemand()` refuses a store without it.
   */
  countDemand?(query?: DemandQuery): Promise<number>;
  /**
   * Wakes this instance's claimer soon after a root is queued by any instance, in any process: `onQueued` is a hint that
   * names no root, a wake-up lost costs at most one sweep. Optional: a store without it is never woken from outside.
   */
  watchQueued?(onQueued: () => void): Promise<ChildExecutionQueueWatch>;
  /**
   * How many tenants have a `Queued` or `Running` row in this store's queues, roots and children together (#1616): what
   * `agboss.cluster.queue.tenants_active` reports — a number, never a tenant. Optional: a store without it reports none.
   */
  countActiveTenants?(): Promise<number>;
  /**
   * Non-zero counts of currently-at-work, non-waiting rows with live leases in this queue, keyed by tenant id (#1616).
   * Required on both queues when root and child queues are on different backends and `maxConcurrentPerTenant` or `TenantLeastInFlight` is enabled.
   * When `options.areLeasesElsewhere` is `true`, a running row with no local lease row counts as active until it ends.
   */
  activeCountsByTenant?(options?: {
    readonly areLeasesElsewhere?: boolean | undefined;
  }): Promise<ReadonlyMap<string, number>>;
  /**
   * Distinct tenants with a `Queued` or `Running` row in this queue, sorted by `tenantId`, paged by cursor (#1616). No `KEYS`/`SCAN`.
   * Used to compute the exact bounded union across split backends for `agboss.cluster.queue.tenants_active`.
   */
  listActiveTenants?(page: {
    readonly limit: number;
    readonly after?: string | undefined;
  }): Promise<ActiveTenantsPage>;
  /**
   * Marks a claimed root as waiting for its remote children, or at work again (#1616); `false` when it is not this store's `Running` or
   * `Paused` root. A waiting row takes no place under `maxConcurrentPerTenant`, so a tenant whose parents fill its cap can still run
   * their children. Never refused: a parent that goes on may take its tenant over the cap. Needed by a store that `claimsFairly`.
   *
   * `leaseToken` is the token of the lease that moves the run. A call that comes late changes nothing and answers `false`: one under a
   * lower token than the row's last mark, or than the execution's lease where the store's database keeps it, and a `true` whose lease was
   * released. That is enough because a holder never writes `true` and then `false` under one token but at its stop: it goes on only after
   * a `reclaim`, which gives it the next token. Keep the last token on the row through claims, requeues and ends. The holder makes the
   * same call again at each renewal of its lease, so a late one that no token refuses stands for one renewal at most.
   */
  markWaitingForChildren?(
    tenantId: string,
    executionId: string,
    isWaiting: boolean,
    leaseToken: number,
  ): Promise<boolean>;
  /**
   * Whether a `Queued` root waits whose tenant `fairness` lets run one more (#1616): a read, nothing is claimed. A worker whose claim found
   * nothing tells by it a cap that holds the rows back from a build that may not start them. Needed by a store that `claimsFairly`.
   */
  hasQueuedUnderCap?(fairness: QueueClaimFairness): Promise<boolean>;
  /** Tells the workers a root was queued (PostgreSQL `NOTIFY`): called after `enqueue`. Optional. */
  notifyWorkAvailable?(): Promise<void>;
}
