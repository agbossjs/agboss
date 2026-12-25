import type {
  ErasureCancelOutcome,
  ErasureJob,
  ErasureOpen,
  ActorRewriteRecord,
  ErasureScope,
  ErasureStatus,
  ScopedTreePage,
  TreeKeys,
} from "./execution-erasure.js";
import type { ExecutionIdentity } from "./execution-identity.js";
import type { Milliseconds } from "../units/index.js";
import type { InterruptMode } from "../app/interrupt-types.js";
import type { NewStatusTransition } from "../turns/index.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { EndedTree } from "./execution-audit-log.repository.js";
import { waitOf } from "./clock.js";
import type {
  FrameworkHold,
  FrameworkHoldRequest,
  HeldTreePage,
  HeldTreeQuery,
} from "./execution-hold.js";
import { WakeDemandLeases } from "./wake-demand-leases.js";
import type { PendingSteer, SteerClaim, SteerRecorded, SteerRecording } from "./execution-steer.js";
import type { CancelRequestOptions } from "./cancel-request.js";
import type { StoreDescriptor } from "./store-descriptor-types.js";
import type { TreeGone, ClaimedExecution } from "./tree-gone.js";
import type { HoldsDataOfEach, IsSweepOver } from "./tree-data-probe.js";
import type { BeginUndoAnswer, UndoLease, TreeUndoMark, UndoRequest } from "./execution-undo.js";

export type { StoreDescriptor };
export * from "./execution-undo.js";
export type { ExecutionIdentity };
export type { PendingSteer, SteerClaim, SteerRecorded, SteerRecording };
export type { FrameworkHold, FrameworkHoldRequest, HeldTreePage, HeldTreeQuery };

export type { CancelRequestArgs, CancelRequestOptions } from "./cancel-request.js";
export { optsOutOfLeaseCheck, storeDescriptorOf } from "./store-descriptor.js";

/**
 * The lease of one execution tree (#265, Q58): whoever moves the tree (`app.execute`,
 * `app.resume`) holds it, so one instance at a time continues it. It carries its own key, so
 * `renew` and `release` need no lookup.
 */
export interface ExecutionLease {
  /** The tenant of the tree (`"default"` until tenants, #261). */
  readonly tenantId: string;
  /** The root execution of the tree (`executionContext.root.executionId`). */
  readonly rootExecutionId: string;
  /** The application instance that holds it. */
  readonly holderInstanceId: string;
  /**
   * The fence of the holder (#471: `executionContext.fence.token`): a counter of this one lease key
   * `(tenantId, rootExecutionId)` — 1 for its first holder, + 1 on every `acquire` after an expired
   * or released lease —, never a sequence across keys. Every implementation keeps it so (a
   * distributed store counts per key, not by its own revision).
   */
  readonly token: number;
  /**
   * When the lease ends unless renewed, on the store's clock (#533: the database's for a networked
   * store) — information only: no instance compares it with its own clock.
   */
  readonly expiresAt: Date;
  /**
   * How long the lease stays live after the store's own instant of this take (#533): `expiresAt −
   * now`, both on the store's clock (`remainingOf`). The holder trusts it for `remaining` minus a
   * safety margin from the moment it sent the request, on its monotonic clock — never its wall clock.
   */
  readonly remaining: Milliseconds;
  /**
   * The holder this `acquire` took the lease over from (#501): set only when the key's last lease
   * had expired without a release — its holder froze, died or was cut off —, never after a release
   * or for a first lease. Optional: a store that leaves it out still works; its takeovers name no
   * previous holder.
   */
  readonly takenOverFrom?: PreviousLeaseHolder;
}

/** Who held a lease that expired before another `acquire` took it over (#501). */
export interface PreviousLeaseHolder {
  readonly holderInstanceId: string;
  readonly token: number;
}

/** The previous holder of a stored lease that expired by `now` without a release (#501). */
export const takenOverFromOf = (
  stored: { readonly holderInstanceId: string; readonly token: number } | undefined,
  isExpired: boolean,
): { readonly takenOverFrom?: PreviousLeaseHolder } =>
  stored === undefined || !isExpired
    ? {}
    : { takenOverFrom: { holderInstanceId: stored.holderInstanceId, token: stored.token } };

/**
 * The time a lease ending at `expiresAt` has left at `now` (#533), both on the store's clock: whole
 * milliseconds rounded down — a store never overstates it — and never below 0.
 */
export const remainingOf = (expiresAt: Date, now: Date): Milliseconds =>
  waitOf(Math.floor(expiresAt.getTime() - now.getTime()));

/**
 * How a fenced-effect or an outbound-call store checks the lease against its write (#526):
 * `leaseCheck` of the store.s `static store`.
 */
export enum LeaseCheck {
  /**
   * In the write's own transaction, on the lease store's backend (the default): assembly checks the
   * store and the application's lease store declare one `backend`.
   */
  Atomic = "atomic",
  /**
   * The explicit opt-out: the lease is read outside the write's transaction, maybe on another
   * backend — so a holder whose lease was just taken over can still write. **No protection against
   * a double charge or a second owner's write.** Not checked at assembly. It takes a `leaseCheckReason`
   * (Decision 104): without one, assembly fails `[application.lease-check-not-atomic]` (exit 3); with
   * one, the start warns it (an error under `language: { warnings: error }`) and `agboss describe`
   * prints the reason — P2 and P3 do not hold on that store.
   */
  WithoutDoubleChargeProtection = "without-double-charge-protection",
}

/**
 * Infrastructure (#265, Q58): one lease per execution tree, keyed by `(tenantId,
 * rootExecutionId)` — atomic and lease-based, so a lease expires by itself when its holder dies.
 * Listed only in `@Application({ providers })`; the built-in default is in memory. Your own
 * `extends ExecutionLeaseRepository`. The store decides expiry by its own time (#533, `StoreClock`:
 * a networked store's database clock, inside each statement; in-memory and SQLite the host's) and
 * answers the time left (`remaining`), never an instant a holder would compare with its own clock.
 */
export abstract class ExecutionLeaseRepository extends WakeDemandLeases {
  /**
   * Where the store's rows live (#526, #825): `{ backend }` — `"postgres"`, `"postgres:billing"`;
   * a fenced-effect or outbound-call store on the same backend checks its leases in its own
   * transaction. `{ backend: undefined }`: undeclared.
   */
  static readonly store: StoreDescriptor = { backend: undefined };

  /**
   * Why the store never collects the fence rows of ended trees (#1689), when it has no `deleteCollectableFencesBefore`: a
   * store that keeps its leases in a cluster, where no ended lease is ever swept, says so here. `undefined`: it collects them.
   * Declared, never inferred: the contracts fail a store with neither the method nor a reason, and one with both.
   */
  readonly keepsFenceRows: string | undefined = undefined;

  /**
   * Whether the store answers (#300): resolves when it is reachable, rejects with why not. One fast
   * round trip (`SELECT 1`, a `PING`), never a scan — `app.checkReadiness()` calls it under a
   * timeout of its own.
   */
  abstract ping(): Promise<void>;

  /**
   * Claims a new execution's identity (#591) — a root, a child or a recursion level — before
   * anything else of it is written: `true` when no execution ever had `executionId`, under any
   * tenant, and the id is now taken; `false` when it was taken before — a refusal, nothing written.
   * One atomic insert-if-absent: of concurrent claims of one id, on any instances, exactly one gets
   * `true`. Never removed — a finished, failed or cancelled execution's id is never handed out
   * again — and independent of the leases: `acquire` of an existing tree (a resume, a recovery)
   * never asks it.
   */
  abstract claimExecutionId(identity: ExecutionIdentity): Promise<boolean>;

  /**
   * Closes an id that was claimed for a root which then never came to be (#1689: a replayed `app.enqueue` answers the first
   * root, and the id claimed for the new one names nothing). An id without a lease row is never taken from here on, and its
   * fence row counts as one of a tree that ended now, so the GC of fence rows removes it; a tree that ever had a lease is
   * left as it is. The execution id itself stays. A store without it keeps the row, harmless.
   */
  closeUnusedExecutionId?(execution: ClaimedExecution): Promise<void>;

  /**
   * Removes the lease row of trees that ended (#1661): for each tree whose lease was released (not retired) before
   * `cutoff` and which `isEnded` answers `true` for, at most `limit` trees. Never a tree that is erased or held, and never
   * one whose lease changed since it was looked at, or whose root waits or runs in the root queue: a save may land after
   * `isEnded` was asked (both checked in the removal). A lease key is an execution id, and a
   * child on another instance leases by its own: the key is resolved to the root it was claimed under (`claimExecutionId`),
   * and `isEnded`, erased and held are asked and read of that ROOT, in the look and in the removal. A key its tenant never
   * claimed names no tree: its row stays. The fence row (the tree's owner and
   * thread keys and its `erased_at` tombstone) and its execution ids are KEPT here: they are the locators an erasure
   * (`treesOfScope`) finds the tree's data by, and other stores may hold that data long after the lease is gone. The fence
   * row goes later, once no store holds data of the tree (`deleteCollectableFencesBefore`); the execution ids never go. The trees
   * whose lease went, by the lease's key (a root's or a child's execution id), so the caller can drop what other stores keep
   * of the roots that no erasure reads (the build identity).
   * `isOver` (#1689) is read between candidates: a tree that is kept stays one for good, so a store ends its walk there — at
   * least one was decided — or after a bounded number of them, and its next call goes on after the last one, never from the
   * start again.
   * A store that does not implement it keeps its rows (the default removes none).
   */
  deleteEndedTreeMetadataBefore(
    cutoff: Date,
    limit: number,
    isEnded: EndedTree,
    isOver?: IsSweepOver,
  ): Promise<readonly ExecutionTree[]>;
  deleteEndedTreeMetadataBefore(): Promise<readonly ExecutionTree[]> {
    // the default keeps every row: a store that sweeps overrides it
    return Promise.resolve([]);
  }

  /**
   * Removes the fence rows of ended trees no store holds data of (#1689, decision C), at most `limit`: a row whose lease
   * ended before `cutoff` (stamped by `deleteEndedTreeMetadataBefore`), whose lease row is gone and no execution of which
   * has a lease row that is not retired (a child's writes read this row's marks), that is neither erased nor
   * held (P9: those stay for good) and whose tree no unfinished erasure blocks. `holdsData` is asked about the tree (its
   * root and every execution id) and — when the row is the last one of its owner and thread — about the thread too; a row
   * goes only on `false`. The removal checks again, in the store's own transaction, that the row is still what was looked at,
   * that no lease was taken since, and that the other row of the thread the look relied on is still there. The execution ids
   * are never removed: an id is never handed out again. The trees whose row went.
   *
   * The trees of a page are marked before `holdsData` is asked about them all at once: a store that has to read all it keeps
   * reads it once. Fewer answers than trees: the ones behind were not asked about — their marks are lifted, their rows stay and
   * the next call goes on with them. With `isOver` the store takes page after page until it says so or a page gave nothing;
   * without it, one page.
   * A store without it keeps every fence row, and says so and why in `keepsFenceRows`.
   */
  deleteCollectableFencesBefore?(
    cutoff: Date,
    limit: number,
    holdsData: HoldsDataOfEach,
    isOver?: IsSweepOver,
  ): Promise<readonly ExecutionTree[]>;

  /**
   * The tree's lease for `duration` from now; `undefined` while another holder's lease is valid,
   * and for good once its holder retired it (`retire`, #520), the sweep of ended trees removed it, or the fence row of the
   * tree the execution belongs to was collected (#1689: a child that never had a lease included).
   */
  abstract acquire(
    tenantId: string,
    rootExecutionId: string,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined>;

  /**
   * Whether the lease of the key was removed (#1876): `acquire` answers `undefined` for good because the sweep of ended trees
   * removed the lease row, or the fence row of the tree the execution belongs to. `false` for any other key: a free, held or
   * retired lease, and an id the tenant never claimed. A call that waits for a lease asks it after each `acquire` that gave
   * none, and is refused (`ExecutionError.AlreadyTerminal`) instead of waiting for ever. A store that removes leases
   * (`deleteEndedTreeMetadataBefore`) must have it; only one that keeps them all may leave it out.
   */
  isLeaseRemoved?(tree: ExecutionTree): Promise<boolean>;

  /**
   * Extends the lease by `duration` from now and answers the time it has left (#533: `remaining`,
   * on the store's clock — never shorter than before); `undefined` once it is over — expired (`now
   * >= expiresAt`, #534: the instant of expiry belongs to the next taker, the holder included),
   * taken by another holder, or released — and the caller must stop moving the tree.
   */
  abstract renew(
    executionLease: ExecutionLease,
    duration: Milliseconds,
  ): Promise<Milliseconds | undefined>;

  /** Gives the lease up at once (the tree paused, finished or failed); another holder's is kept. */
  abstract release(executionLease: ExecutionLease): Promise<void>;

  /**
   * Gives the lease up for good (#520): the work under it is over — an `AnyWorker` child that
   * answered or failed — so no later `acquire` of its key gets a lease, whoever asks and whenever,
   * and no takeover of finished work can follow. One atomic step, matched as `release` matches
   * (another holder's lease is kept, nothing retired); a retired lease is renewed, yielded and
   * reclaimed no more.
   */
  abstract retire(executionLease: ExecutionLease): Promise<void>;

  /**
   * Marks the holder's lease yielded (#516): its holder waits for children on any instance and no
   * step of the tree runs. It is not a release — the lease stays the holder's: `acquire` of another
   * instance is refused while it is valid, `renew` keeps it (still yielded), and once it expired it
   * is taken over like a held one (`takenOverFrom`). Answers as `renew` does: the time the lease
   * has left (`remaining`, on the store's clock — not extended: a yield is no renewal); `undefined`
   * when the caller no longer holds it (expired at `now >= expiresAt` too, #534).
   */
  abstract yield(executionLease: ExecutionLease): Promise<Milliseconds | undefined>;

  /**
   * The holder takes its lease back (#516: after a yield, before a step runs again) at `token + 1`,
   * held again for `duration` from now, with no `takenOverFrom`; `undefined` when it is no longer
   * the caller's (expired at `now >= expiresAt`, #534 — taken or not —, or released) — the lease
   * `renew` would keep. An expired holder `acquire`s again: a takeover from itself. While an
   * `Immediate` external pause is set (#1341c), the reclaimed token inherits the fence **in the same
   * atomic step**: `fencedThroughToken` becomes `GREATEST(itself, token + 1)`, so the holder's first
   * write on it — and every child's, checked against the root's row — is refused as the fenced token
   * was, and the holder parks. A cancel or stop mark needs no such step: it fences by the row, not by
   * the token.
   */
  abstract reclaim(
    executionLease: ExecutionLease,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined>;

  /**
   * Marks the tree's cancel as requested (#909): durable once this resolves, idempotent, and
   * permanent (#1117) — no retention pass, release, retire, take or takeover lifts it, as no lease
   * row and no execution id is ever removed. From then on every fencing store of this backend
   * refuses a new effect of the tree (not a replay, not an undo's) — the root's and every child's,
   * live or taken later — in the transaction that checks the lease. The mark lives on the tree's
   * own lease row, keyed by the tree's root (never by a child's lease): a cancel before the tree's
   * first `acquire` writes a seed row (token 0, released, never held), so that acquire is token 1
   * and no takeover. Changes no lease: the holder keeps it, renews it, runs the tree's undo under it.
   * With a `transition` (#1341d) the thread's status-history row is written **in the same
   * transaction as the mark** — on the same backend, so a crash between them is impossible — and
   * only when this call set the mark: a repeat writes none.
   *
   * With `options.expectedHoldEpoch` (#1552: a cancel of a held tree, `app.cancelHeld` and the hold policy's `ttl`) the
   * mark is set only while, under the same row lock, the tree is held at exactly that epoch with no lift latched —
   * `hold_reason IS NOT NULL AND lift_at IS NULL AND hold_epoch = :expectedHoldEpoch` (`hold_epoch` is never reset, so the
   * epoch alone would also match a tree already lifted). Otherwise it resolves `false` and writes nothing: no mark, no
   * history row. Resolves `true` when the mark is set — by this call or before; always `true` without the option.
   */
  abstract requestCancel(
    tree: ExecutionTree,
    transition?: NewStatusTransition,
    options?: CancelRequestOptions,
  ): Promise<boolean>;

  /**
   * Whether the tree's cancel mark is set (#1152): read from its own lease row (permanent, #1117),
   * `false` for a tree never asked. Changes nothing, takes no lease; the sweep reads it.
   */
  abstract isCancelRequested(tree: ExecutionTree): Promise<boolean>;

  /**
   * Marks the tree's stop as requested (#1341b, `app.stop`): durable once this resolves, idempotent
   * and permanent like the cancel mark, on the tree's own lease row (a seed row before its first
   * `acquire`), changing no lease. `mode` only escalates — `AfterStep` becomes `Immediate`, never
   * back. From then on, when the mode is `Immediate` and no cancel is marked, every fencing store of
   * this backend refuses a new effect of the tree with `ExecutionStopFencedError` — an undo's too, unless its key
   * names an undo the row records as begun: such an undo is ended, never left half done; an `AfterStep` stop fences nothing — the step in flight commits. With
   * a `transition` the thread's status-history row is written in the mark's own transaction, only
   * when this call set or escalated the mark.
   *
   * Resolves `false`, nothing written, only when the undo of the WHOLE tree has begun or is finished on the row and the tree
   * is not held (a hold reason and no lift latched): it is too late to keep anything. Otherwise `true`: the stop is marked.
   * Of a held tree it is the way out: `isHeldStop` is set in the same transaction, also when a stop was marked before, and
   * nothing of the tree is undone any more. The undo of a part neither refuses a stop nor is changed by it.
   */
  abstract requestStop(
    tree: ExecutionTree,
    mode: InterruptMode,
    transition?: NewStatusTransition,
  ): Promise<boolean>;

  /**
   * Begins an undo, under the caller's own lease, in one transaction on the tree's fence row — the row a stop is marked on,
   * so the two have an order. In this order: an erased tree is refused (`ExecutionError.Erased`); a lease that is over
   * (released, retired, expired, taken at another token or by another holder, or no lease of this tree) answers
   * `LeaseLost`, no fence row written (a cluster store mirrors its lease with `CLUSTER_LEASE_EXPIRY`, so it sees expiry
   * once a takeover mirrors a higher token, like every other fenced write); a token an `Immediate` pause or a hold fenced is refused as a fenced write is (a
   * child's lease by the root's current token); `isHeldStop` answers `Stopped`, for every `undoId` and with every cancel; a
   * recorded `undoId` answers `Begun`, also after a later stop, so the next holder ends it; a stop with no cancel answers
   * `Stopped`; otherwise the undo is recorded and answered `Begun`. The scope `Tree` under a child's lease rejects. A
   * rejection says that the outcome is not known: nothing is undone, and the caller asks again with the same `undoId`.
   */
  abstract beginUndo(
    tree: ExecutionTree,
    lease: UndoLease,
    undo: UndoRequest,
  ): Promise<BeginUndoAnswer>;

  /**
   * Finishes a begun undo once everything it covers is undone, checked as `beginUndo` checks (`false`: the lease is over).
   * The undo of a part is removed from the row while no stop is marked; with a stop, and for the whole tree, it stays as
   * finished. One that is not recorded or not begun, and any under `isHeldStop`, changes nothing.
   */
  abstract finishUndo(tree: ExecutionTree, lease: UndoLease, undoId: string): Promise<boolean>;

  /** The tree's stop mark (#1341b), read from its own lease row; `undefined` for a tree never stopped. */
  abstract stopOf(tree: ExecutionTree): Promise<StopMark | undefined>;

  /**
   * Marks the tree as paused from outside (#1341c, `app.pause`): `isExternallyPaused` and its
   * `reason` on the tree's own lease row (a seed row before the first `acquire`), durable once this
   * resolves, idempotent — a repeat only updates the reason —, changing no lease. With
   * `InterruptMode.Immediate` the row's `fencedThroughToken` becomes `GREATEST(itself, the row's
   * current token)`: from then on a write of the tree's root lease at that token or below is refused
   * with `ExecutionError.Fenced`, in the transaction that checks the lease — a stale step in flight
   * is fenced, a lease taken at `token + 1` by `acquire` (an unpause, a cancel's unwind) is not — a
   * `reclaim` while the pause is set inherits the fence (see `reclaim`). The fence only
   * ever rises and is never cleared on the same token. The thread's history row is written in the
   * same transaction, only when this call set the mark.
   */
  abstract requestPause(
    tree: ExecutionTree,
    request: PauseRequest,
    transition?: NewStatusTransition,
  ): Promise<void>;

  /**
   * Lifts the tree's external pause (#1341c, `app.unpause`): `isExternallyPaused` is cleared, its
   * reason with it; `fencedThroughToken` stays — it is lifted only by a lease at a higher token. A
   * tree not paused from outside is a no-op, no history row either.
   */
  abstract unpause(tree: ExecutionTree, transition?: NewStatusTransition): Promise<void>;

  /** The tree's external pause and its fence (#1341c), and its framework hold (#1458), from its own fence row. */
  abstract pauseOf(tree: ExecutionTree): Promise<PauseMarks>;

  /**
   * Freezes the tree with the framework's hold (#1458, `frameworkHold`): its own slot beside an
   * operator's pause, on the tree's fence row (a seed row before the first `acquire`), durable once this
   * resolves. With the hold raised, `fencedThroughToken` becomes `GREATEST(itself, the root lease's
   * current token)` in the same step (`InterruptMode.Immediate`): a write of the tree's root lease at
   * that token or below is refused — a stale step in flight is fenced —, and a `reclaim` while the hold
   * is set inherits the fence. `holdEpoch` rises by one and `heldAt` is the store's clock, only when this
   * call raised the hold: a repeat on a held tree changes nothing and returns the hold as it is (the
   * first reason stays). The thread's history row, when given, is written in the same transaction, once.
   *
   * Whoever reads a hold reads its word through `holdReasonOfWord` (#1851): one this build does not know is a
   * hold too (`HoldReason.Unrecognised`, the word in `recordedReason`), never "no hold" and never an error.
   */
  abstract raiseFrameworkHold(
    tree: ExecutionTree,
    request: FrameworkHoldRequest,
    transition?: NewStatusTransition,
  ): Promise<FrameworkHold>;

  /**
   * Latches the start of a lift of the tree's framework hold (#1458, `app.liftHold`): `lift_at =
   * COALESCE(lift_at, now)` on the hold row, durable once this resolves — a lift that died half way and is
   * retried reads the very same `liftAt`, so the time a hold took (`liftAt - heldAt`) is never counted twice
   * nor longer. Returns the hold with its `liftAt`; `undefined` for a tree that is not held. The hold stays
   * set (and the tree frozen) until `clearFrameworkHold`. With `epoch`, a `holdEpoch` compared in the same step (#1843): a tree held
   * under another epoch by now is not that hold — nothing is written and `undefined` returned.
   */
  abstract latchHoldLift(tree: ExecutionTree, epoch?: number): Promise<FrameworkHold | undefined>;

  /**
   * Clears the tree's framework hold (#1458): the hold's reason, build, `heldAt` and `liftAt` are removed in
   * one step with the thread's history row, once; `holdEpoch` stays (it only rises) and so does the fence
   * (`fencedThroughToken` is lifted only by a lease at a higher token). A tree not held is a no-op, no
   * history row either. Called when a lift completes and when a held tree ends (`app.stop`, `app.cancelHeld`). With
   * `holdEpoch`, compared in the same step (#1843): a hold of another epoch stands, no history row.
   */
  abstract clearFrameworkHold(
    tree: ExecutionTree,
    transition?: NewStatusTransition,
    holdEpoch?: number,
  ): Promise<void>;

  /**
   * The trees the framework holds (#1458), in the order of `(tenantId, rootExecutionId)`: one page of at
   * most `limit`, after the cursor, filtered by tenant, reason and build (`HoldReason.Unrecognised`: every word
   * that is none of `KNOWN_HOLD_WORDS`, #1851). What `app.listHeld`, the held
   * gauge and the health component read.
   */
  abstract listFrameworkHolds(query: HeldTreeQuery): Promise<HeldTreePage>;

  /**
   * Records an operator's directive on the tree's fence row (#1529, `app.steer`), in one transaction with
   * its checks and the thread's status-history row (the thread's status unchanged, the actor guarded,
   * #1471): refused with `ExecutionError.Erased` once the row says erased, with `ErasureInProgressError`
   * while an erasure blocks the tenant, the owner given or the row's owner or thread, with
   * `ExecutionError.AlreadyTerminal` for a tree with a cancel or stop mark and with `ExecutionError.Held`
   * for one the framework holds — nothing written. Otherwise the directive replaces the pending one (a
   * seed row before the first `acquire`); the replaced one is returned when nobody had claimed it.
   */
  abstract recordSteer(tree: ExecutionTree, recording: SteerRecording): Promise<SteerRecorded>;

  /** The tree's pending directive (#1529), claimed or not; `undefined` when it has none. */
  abstract pendingSteerOf(tree: ExecutionTree): Promise<PendingSteer | undefined>;

  /**
   * Claims the pending directive `steerId` for a model call (#1529), atomically: it is claimed when it is
   * still the pending one and nobody claimed it, or `claimKey` did (a replay of the same call: `isFirst`
   * false); `undefined` when another directive replaced it or another call claimed it — nothing written.
   */
  abstract claimSteer(
    tree: ExecutionTree,
    steerId: string,
    claimKey: string,
  ): Promise<SteerClaim | undefined>;

  /** Clears the pending directive when it is still `steerId` (#1529: the tree ended); the cleared one, else `undefined`. */
  abstract clearSteer(tree: ExecutionTree, steerId: string): Promise<PendingSteer | undefined>;

  /**
   * Opens an erasure request (#1471, ADR-0037): in one transaction, the durable job and — for a
   * tenant, an owner or a thread — the block that refuses `claimExecutionId` for its keys. An
   * unfinished request for the same selector is returned as it is (one job, one report).
   */
  abstract openErasure(request: ErasureOpen): Promise<ErasureJob>;

  /**
   * The rewrite of an anonymised actor of the tenant under one of the lookup hashes (the current key's first, then
   * the previous one's, #1471): its pseudonym and whether its organisation goes too; `undefined` when none.
   */
  abstract actorRewriteOf(
    tenantId: string,
    lookupHashes: readonly string[],
  ): Promise<ActorRewriteRecord | undefined>;

  /** The request by its id; `undefined` when unknown. */
  abstract erasureJobOf(jobId: string): Promise<ErasureJob | undefined>;

  /** Up to `limit` requests not completed, oldest first: what the recovery sweep finishes and `agboss erase status` shows. */
  abstract unfinishedErasures(limit: number): Promise<readonly ErasureJob[]>;

  /**
   * Takes the runner's lease on a request for `duration` (the store's clock): `undefined` while
   * another runner's lease is live or the request is complete; else the job with its epoch raised, so
   * a runner that was taken over is refused by `saveErasureState` and `finishErasure`.
   */
  abstract claimErasure(jobId: string, duration: Milliseconds): Promise<ErasureJob | undefined>;

  /** Saves what the runner has done, if its epoch is still the job's and its lease live; `false` otherwise. */
  abstract saveErasureState(
    job: ErasureJob,
    next: { readonly status: ErasureStatus; readonly state: string },
    duration: Milliseconds,
  ): Promise<boolean>;

  /** Completes the request and releases its block in one transaction, if the runner's epoch is current; `false` otherwise. */
  abstract finishErasure(job: ErasureJob, report: string): Promise<boolean>;

  /**
   * Calls a request off (#1453 decision 116), atomically: only a request still in phase 1 (`Blocked`) becomes
   * `Cancelled` and releases its block; in phase 2 (`Erasing`) or completed it is refused, an unknown id says so.
   * The runner's epoch is raised, so a runner still draining finds its next save refused.
   */
  abstract cancelErasure(jobId: string): Promise<ErasureCancelOutcome>;

  /** One page of the trees a scope reaches, ordered by root execution id, from their fence rows. */
  abstract treesOfScope(
    scope: ErasureScope,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage>;

  /**
   * The live forks of a tree (#1621), a page at a time, ordered by root execution id: what an erasure of the source follows.
   * A row that another one names here is not collected (#1689) until the fork's own row is gone or erased.
   */
  abstract forksOf(
    source: ExecutionTree,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage>;

  /**
   * Phase 2's mark (#1471): `erased_at` on the tree's fence row, irreversible, in a transaction of
   * that row alone, with the free-text pause reason cleared; `true` when this call set it. The owner and
   * thread the tree is known by (a run the record store ties to the scope) are kept on the row where it has
   * none, so a crashed erasure finds the tree again by its keys.
   */
  abstract markErased(
    tree: ExecutionTree & Pick<TreeKeys, "ownerId" | "threadId">,
  ): Promise<boolean>;

  /**
   * Whether the tree the execution belongs to takes no payload write any more (#1689): erased, or its fence row being or
   * already collected; `undefined` for any other, an id the tenant never claimed included. One read of the rows the payload
   * writers of the same backend check inside their own transaction: what a store without that transaction (files) asks
   * after its write. A holder asks it beside each take, renewal and reclaim of its lease, and an erasure relies on the answer:
   * read what is written, as the lease itself is, never a replica that may be behind.
   */
  abstract treeGoneOf(execution: ClaimedExecution): Promise<TreeGone | undefined>;

  /**
   * Every mark of the tree's lease row in one read (#1341b): the cancel, the stop, the undos, the pause, the hold and the fence. A take
   * of the lease asks it, and the holder of a queued child before each step of the child (#1859): a mark whose write has
   * resolved is in the next answer, on every instance, so it is read where the marks are written and never from a replica that
   * lags. A read that fails rejects — never an answer without marks: the child then starts nothing.
   */
  abstract markedOf(tree: ExecutionTree): Promise<TreeMarks>;
}

/** What a tree's lease row carries: its cancel mark, and its stop mark when it has one. */
export interface TreeMarks extends PauseMarks {
  readonly isCancelRequested: boolean;
  readonly stop?: StopMark;
  /** The tree's undos, begun and finished (`beginUndo`); absent when there is none. */
  readonly undos?: readonly TreeUndoMark[];
  /** A stop was accepted while the tree was held: final, nothing of the tree is undone after it. */
  readonly isHeldStop?: true;
}

/** How `requestPause` reaches the step in flight, and why the operator paused. */
export interface PauseRequest {
  readonly mode: InterruptMode;
  readonly reason?: string | undefined;
}

/** A tree's external pause (#1341c): the mark while it is set, and the fence that outlives it. */
export interface PauseMarks {
  /** Present while the framework holds the tree (#1458): its own slot, beside `pause`. */
  readonly hold?: FrameworkHold;
  /** Present while the tree is paused from outside. */
  readonly pause?: { readonly reason?: string; readonly mode: InterruptMode };
  /** The highest token of the tree's root lease an `Immediate` pause fenced; never lowered. */
  readonly fencedThroughToken?: number;
}

/** A tree's stop mark: how its stop was requested. */
export interface StopMark {
  readonly mode: InterruptMode;
}
