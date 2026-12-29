import type { RecordEnd } from "../turns/index.js";
import type { Page } from "../app/page.js";
import type { ExecutionRecordStatusQuery } from "./execution-record-status-page.js";
import type {
  BuildStore,
  NewSummary,
  NewTurn,
  NewThread,
  OpenRoot,
  StatusContext,
  Summary,
  ThreadStatusTransition,
  Turn,
  TurnOutcome,
} from "../turns/index.js";
import type { EndedTree } from "./execution-audit-log.repository.js";
import type {
  ExpectedThread,
  FinishingLease,
  KeptHistoryLimit,
  KeptSummaries,
  PinnedRun,
  PrunedTurns,
} from "../turns/index.js";
import type { PauseAnswerRecord } from "../flow/runtime/execution-record.js";
import type { ExecutionRecordStatus } from "./execution-record-status.js";
import type { StoreDescriptor } from "./execution-lease-contract.js";
import type { ChildDemandRootState, DemandQuery, UnleasedRootCounts } from "./wake-demand.js";
import type { ExecutionTree } from "./execution-tree.repository.js";

/**
 * Infrastructure (#261, S28): the records of the application's executions — threads and their
 * owners — keyed by tenant + thread (#261) — one record per execution (a Turn until #268 renames
 * it, carrying its `tenantId`), quality scores, conversation
 * summaries and config snapshots. One per application, listed only in `@Application({ providers })`;
 * the built-in default is in memory. Your own `extends ExecutionRecordRepository`.
 */
export abstract class ExecutionRecordRepository {
  /**
   * Where the store's rows live (#1614), as a lease store declares it: with the `backend` of the application's lease store, a
   * build is recorded on an execution only at a lease token its `builds.stampExecution` finds held in the same transaction.
   * Undeclared, or another one: the instance checks its lease in its own process only.
   */
  static readonly store: StoreDescriptor = { backend: undefined };

  /**
   * Whether the store answers (#300): resolves when it is reachable, rejects with why not. One fast
   * round trip (`SELECT 1`, a `PING`), never a scan — `app.checkReadiness()` calls it under a
   * timeout of its own.
   */
  abstract ping(): Promise<void>;
  /**
   * A new thread (#261 S72: its key is `tenantId` + `threadId` — the same id in two tenants is two threads); with an `ownerId`,
   * only that owner may continue it; with a `threadId`, the caller's own id (#262 Q4) — one the tenant has already is kept as
   * it is, and a swept one is made again only by its owner **and** for its own workflow: asked for another workflow it stays swept
   * and the call resolves as for any thread that is there (the caller's `threadOwner` says it is unknown) — else one is made,
   * never an id the tenant has a thread of (#550: an `IdGenerator` may repeat one — mint the next). A caller who may not use the
   * thread gets `ExecutionError.UnknownThread`, or `ExecutionError.ThreadOwnerMismatch` from a lease store that compares the owner as
   * it claims the execution's id: both are allowed, and neither names an owner or a workflow.
   * Its id. Every read by thread below names the thread by both, `(tenantId, threadId, …)`. With `rootExecutionId` (#1609) it
   * throws `ExecutionError.Erased` (`erasedWriteOf`) and writes nothing once that tree's fence row has `erased_at`. The
   * check is the first thing the write's transaction does, before any other lock (a run's, a thread's): seed the tree's fence
   * row when it is absent (with the owner and thread the write knows), lock it by its key alone — `SELECT erased_at … WHERE
   * tenant_id = ? AND root_execution_id = ? FOR SHARE` (ADR-0037) —, then test `erased_at` in the row returned. So
   * `markErased` waits for the write or the write sees its mark. A lock that finds no row locks nothing: never skip the seed,
   * never put `erased_at` in the `WHERE` of the locking read. The transaction is READ COMMITTED: under a snapshot taken before
   * the seed (REPEATABLE READ) the locking read may not see the row; one that returns no row is an error, never "not erased".
   * A tree that was collected has no fence row any more (#1689): before the seed read `fence_collected` on the tree's id row in the
   * same transaction, locked, and refuse a tree where it is 0 or more as an erased one — a seed would make the collected row again.
   * MongoDB: an upsert that changes a field of the fence document every time (`$inc: { fenceChecks: 1 }`) — `$setOnInsert` alone
   * changes nothing on a document that is there, so nothing conflicts and nothing is locked —, the transaction run again on a
   * `WriteConflict` (the ingress and the worker of one tree conflict too, not only an erasure). The fence row is always the
   * database's, beside the records: a cluster store (Redis) only mirrors the mark and is never asked here.
   */
  abstract createThread(thread: NewThread): Promise<string>;
  /** Whether the tenant has the thread: another tenant's thread does not exist for it. */
  abstract hasThread(workflow: string, tenantId: string, threadId: string): Promise<boolean>;
  /** The thread's owner (`owner: undefined` = created without one); `undefined` = no such thread. */
  abstract threadOwner(
    workflow: string,
    tenantId: string,
    threadId: string,
  ): Promise<{ readonly owner: string | undefined; readonly isSwept?: true } | undefined>;
  /**
   * Appends a record. The thread's status change it makes (#1341d) is written to
   * `thread_status_transitions` in the very transaction of the write; `context` names the command
   * behind it (`trigger`, `reason`, `actor`, `leaseToken`) when there is one. With `expected` the thread's workflow and owner
   * are compared in that same transaction: another owner's thread is `ExecutionError.ThreadOwnerMismatch`, a thread that is
   * gone, swept or of another workflow `ExecutionError.UnknownThread`, and nothing is written (review 0.1.4, C3).
   * It throws `ExecutionError.Erased` (`erasedWriteOf`) and writes nothing once the tree `(turn.tenantId, turn.runId)` has
   * `erased_at` (#1471), checked first in the transaction as `appendIfRunAbsent` says; a record with no `runId` checks no tree.
   * `complete`, `completeIfStatus`, `completeUnlessInterrupted` and `completeUnderLease` only change the row that is there: with
   * none they write nothing, no history row either.
   */
  abstract append(turn: NewTurn, context?: StatusContext, expected?: ExpectedThread): Promise<Turn>;
  /**
   * `append` only while the record's run — `turn.runId` in its tenant — has no record yet, as one atomic step (#1614,
   * ADR-0045): the ingress that queued a root and the worker that claimed it both ensure the run's `queued` record, and the
   * second finds the first's and writes nothing — a run never has two, and a late write never moves a `running` or `answered`
   * record back to `queued`. `isNew: false` with the record that was there when the run had one. It throws
   * `ExecutionError.Erased` (`erasedWriteOf`) and writes nothing once the tree `(turn.tenantId, turn.runId)` has `erased_at`
   * (#1609): the fence row seeded, locked by its key alone, then tested, first in the transaction, as `createThread` says.
   */
  abstract appendIfRunAbsent(
    turn: NewTurn,
    context?: StatusContext,
  ): Promise<{ readonly turn: Turn; readonly isNew: boolean }>;
  /**
   * Completes a paused record (same id) with its final outcome; its status change is written to
   * the thread's history in the same transaction (#1341d).
   */
  abstract complete(turnId: string, outcome: TurnOutcome, context?: StatusContext): Promise<void>;
  /**
   * Compare-and-set (#265 S66 h): writes the outcome only while the record's status is `expected`,
   * atomically; `true` when it did. A resume marks its paused record `running` this way, so its
   * write never lands over the outcome a holder wrote meanwhile.
   */
  abstract completeIfStatus(
    turnId: string,
    expected: ExecutionRecordStatus,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean>;
  /**
   * Completes a running record with its final outcome only while its tree — the record's `tenantId`
   * and `runId` — carries no stop or cancel mark on its lease row (#1341b), read in the write's own
   * transaction: the store is on the lease store's backend (as the thread's status history, #1341d),
   * so a mark written meanwhile by any instance serializes with it and a finish never lands over a
   * durable mark. `true` when it wrote, `false` when it refused (nothing written).
   *
   * It refuses two more finishes (#1850), in the same transaction: one of a record that ended already (`answered`, `failed`,
   * `cancelled`, `stopped`, `guarded`), and one of a holder that lost the tree — the tree's lease row carries another token than
   * `lease`, or its token under another instance. So a holder that stalled past its lease never writes `answered` over a tree
   * that another instance is undoing or has ended. A tree with no lease row is not refused for that; no clock is read (a lease
   * that ran out and that nobody took is still its holder's). Read the row in a way a take of the lease waits for or conflicts
   * with (`FOR SHARE`; MongoDB: a write to it in the transaction).
   */
  abstract completeUnlessInterrupted(
    turnId: string,
    outcome: TurnOutcome,
    context?: StatusContext,
    lease?: FinishingLease,
  ): Promise<boolean>;
  /**
   * Completes a record with how its run ended without a finish — failed, cancelled or stopped — only for the holder of its tree
   * (#1850). It refuses the same two writes as `completeUnlessInterrupted`, compared in the same transaction the same way, and says
   * which: first the lease — `LeaseLost`, the tree is another holder's now —, then the record — `AlreadyEnded`. The tree's stop or
   * cancel mark refuses nothing here: this write carries it out. A refusal writes nothing, no history row either.
   *
   * The same write puts a root that never began back to `queued` (#1890), with a context that names the thread's status: `outcome` may
   * say any status, and the refusals are the same.
   */
  abstract completeUnderLease(
    turnId: string,
    outcome: TurnOutcome,
    context?: StatusContext,
    lease?: FinishingLease,
  ): Promise<RecordEnd>;
  /**
   * The thread's status history (#1341d), oldest first: one row per change of its status, written
   * in the transaction of the change (a record's status write, a lease's stop or cancel mark);
   * empty for a thread with none. Removed with the thread (`deleteIdleThreads`, and its tree's
   * `forgetTree` when no history is kept).
   */
  abstract statusHistory(
    tenantId: string,
    threadId: string,
  ): Promise<readonly ThreadStatusTransition[]>;
  /**
   * Removes the thread's status history (#1341d): what `forgetTree` does when the application keeps
   * no execution history (`@Workflow.historyTtl` is `Ttl.None`), so no row of it outlives its
   * thread's transient rows. Idempotent; a thread with none is a no-op.
   */
  abstract forgetStatusHistory(tenantId: string, threadId: string): Promise<void>;
  /** The last `limit` records of a thread, oldest first, those of the same instant in the order they were appended. */
  abstract lastTurns(tenantId: string, threadId: string, limit: number): Promise<Turn[]>;
  /**
   * The roots of a thread that are not over (#1609): its records that name a run (`runId`) and are `queued`, `running` or `paused`,
   * of any workflow, oldest first, those of the same instant in the order they were appended — all of them, however many ended
   * records the thread has. `app.cancel`, `app.stop` and `app.pause` find what to end or freeze by it, so it selects by status
   * in one read, on an index of the open records, and reads and answers the fields of `OpenRoot` alone: never the task, the answer, the
   * route or the steps, so a record that is not readable never refuses it.
   */
  abstract findOpenRootsByThread(tenantId: string, threadId: string): Promise<readonly OpenRoot[]>;
  abstract byIds(ids: readonly string[]): Promise<Turn[]>;
  /**
   * A page of the records with `query.status`, oldest first, those of the same instant in the order they
   * were appended: up to `query.limit`, after the page whose `nextCursor` is `query.cursor`. Recovery reads `ExecutionRecordStatus.Running` (#265 S30).
   */
  abstract findByStatus(query: ExecutionRecordStatusQuery): Promise<Page<Turn>>;
  /**
   * The roots that need a worker and have none (#786), counted in one read by the store's own time: `running` with no live
   * lease, and resting ones an operator's call died on (`UnleasedRootCounts`). Read beside the lease and fence rows, on the
   * same backend, and on a partial index of the running roots. Optional until every store has it:
   * `app.readClusterDemand()` refuses a store without it (`store.deployment-unsupported`), it never reads 0 for it.
   */
  countUnleasedRunningRoots?(query?: DemandQuery): Promise<UnleasedRootCounts>;
  /**
   * Evaluates database-owned eligibility for roots whose child demand was listed off-database (#786).
   * Used by `clusterDemandOf` when `childQueue` is queried through `listDemandByRoot`.
   */
  filterChildDemandRoots?(
    trees: readonly ExecutionTree[],
    query: DemandQuery,
  ): Promise<readonly ChildDemandRootState[]>;
  /**
   * The record an execution of the tenant wrote (#808), by its id (`runId`, a root's: its A2A task
   * id) — the latest one if it wrote several —, however many later records its thread has;
   * `undefined` when it wrote none. Read repair finds a task's root record this way.
   */
  abstract findByTenantIdAndRunId(tenantId: string, runId: string): Promise<Turn | undefined>;
  /**
   * The sweep of `@Memory({ ttl })` (#1303): removes each workflow's threads last active before its
   * `cutoffs` entry, with their records, summaries, owners and pause answers — never a thread with a
   * `running`, `paused` or `queued` record, or of a run `isEnded` does not answer `true` for (asked
   * once per run), nor one with a record created since the cutoff, unless it is `written`, nor one with a row of its
   * status history since then (a run that ended after a long pause): decided again inside the removal. A thread's activity is its newest write: one with an older time never moves it back (#1609). How many threads went (a bounded batch).
   */
  abstract deleteIdleThreads(
    cutoffs: ReadonlyMap<string, Date>,
    isEnded: EndedTree,
  ): Promise<number>;
  /**
   * Brings a thread within its limits (#1661, `@Memory({ keptHistory })`), whether or not it ever goes idle. What is no limit is
   * refused before anything goes (`assertKeptLimits`: a `RangeError`). First the
   * summaries no reader sees go: for each of `compactions` all but its newest `summaries`, and every one of a memory that is none of them. Then the records past every one of
   * `limits` go, oldest first, with the pause answers of their runs: read the thread's records newest first as `SizedTurn`s
   * (`isReadableTurn`, `storedTurnBytes` — a column of your own written with the record saves reading the texts) and remove what
   * `turnsPastLimits` names, given `storedSummaryBytes` of the summaries left; each only while it is still not
   * `running`, `paused` or `queued` (a `written` one, never run, goes too), and none whose run `isPinned` answers `true` for. The status history is cut to what the records kept reach back to. A readable
   * record that one of `compactions` has not summarised yet stays past the limits, unless that one `isSkipped`: `unsummarised` counts
   * those that went.
   */
  abstract pruneThreadTurns(
    tenantId: string,
    threadId: string,
    limits: readonly KeptHistoryLimit[],
    compactions?: readonly KeptSummaries[],
    isPinned?: PinnedRun,
  ): Promise<PrunedTurns>;
  /**
   * The build store (#1465, ADR-0043): a build saves its resume snapshot once under its hash and takes a monotonic rank
   * per `buildId`; each root execution names the build that started it and the one that took it last; liveness rows
   * say which builds are alive. One property, so a store of its own implements one object (`BuildStore`).
   */
  abstract readonly builds: BuildStore;
  /** Records of the thread after the compaction's last summary, oldest first (#120 PR 3). */
  abstract uncovered(tenantId: string, threadId: string, memory: string): Promise<Turn[]>;
  /** Up to `limit` records right before `turnId`, oldest first; none when that record is gone (pruned by a run beside this one). */
  abstract before(
    tenantId: string,
    threadId: string,
    turnId: string,
    limit: number,
  ): Promise<Turn[]>;
  /** 1-based position of a record among those the thread still holds: a pruned one no longer counts, and is itself at 0. */
  abstract turnNumber(tenantId: string, threadId: string, turnId: string): Promise<number>;
  /**
   * A summary of a thread: it carries the thread's `tenantId` and `threadId`. With a `rootExecutionId` it throws
   * `ExecutionError.Erased` and writes nothing once that tree has `erased_at` (#1471), checked first in the insert's own
   * transaction as `createThread` says; the id is not stored. In the same transaction, serialised with another `addSummary` of
   * the thread and memory: `undefined`, nothing written, when `toTurnId` or `firstNewTurnId` names a record that is gone or that
   * a summary of the same memory already covers.
   */
  abstract addSummary(summary: NewSummary): Promise<Summary | undefined>;
  /** The compaction's latest `limit` summaries of the thread, oldest first. */
  abstract latestSummaries(
    tenantId: string,
    threadId: string,
    memory: string,
    limit: number,
  ): Promise<Summary[]>;
  abstract summaryCount(tenantId: string, threadId: string, memory: string): Promise<number>;
  /**
   * Keeps how a pause of a tree was resolved (#267 S107), once per pause of the tree (by its
   * tenant, `rootExecutionId` and `step.idempotencyKey`: a second save is ignored; #676 — a step
   * key names no tree, so another tree's pause under the same key keeps its own answer) — the
   * permanent log `ExecutionRecord.pauses` reads, whatever the pause records' retention removed
   * since.
   */
  abstract savePauseAnswer(
    tenantId: string,
    rootExecutionId: string,
    answer: PauseAnswerRecord,
  ): Promise<void>;
  /**
   * Writes that a pause's answer was not taken (I12): `answer` (`isTaken: false`) over any entry of
   * the same tenant, `rootExecutionId` and `step.idempotencyKey`, keeping that entry's place in the
   * order — and a `savePauseAnswer` that comes after is ignored, so in either order the final entry
   * says *not taken* and keeps the answer and who gave it.
   */
  abstract markPauseAnswerNotTaken(
    tenantId: string,
    rootExecutionId: string,
    answer: PauseAnswerRecord,
  ): Promise<void>;
  /** The resolved pauses of a tree, in the order they were asked (ties in the order saved). */
  abstract findPauseAnswersByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<PauseAnswerRecord[]>;
}
