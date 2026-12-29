import type { FinishingLease, RecordEnd } from "./record-end.js";
import type { DatabaseSync } from "node:sqlite";
import { type Usd } from "../units/index.js";
import type { BuildStore } from "./build-types.js";
import type { KeptHistoryLimit, KeptSummaries, PrunedTurns } from "./kept-history.js";
import type { OpenRootStore } from "./open-roots.js";
import type { StatusContext, ThreadStatusTransition } from "./status-transition.js";
/** Terminology: a Turn is one question → replyWith round (one run). A thread is a client's sequence of Turns. */

/**
 * Where a Turn is: `running` while its execution moves (#265 S30: what recovery looks for), then
 * how it ended — `answered`, `guarded`, `failed`, `stopped`, `cancelled` — or `paused`; `written` — a past turn an eval case
 * wrote into its thread, never run (#396 S6): a turn of the thread, never a run to score or replay;
 * `queued` — a child waiting for an instance to claim it (#333 PR 2: its queue row; no Turn is).
 */
export type TurnStatus =
  | "running"
  | "answered"
  | "guarded"
  | "failed"
  | "stopped"
  | "cancelled"
  | "paused"
  | "queued"
  | "written";
/** Every {@link TurnStatus}, in that order (the SQLite store's check of a status it reads). */
export const TURN_STATUSES = [
  "running",
  "answered",
  "guarded",
  "failed",
  "stopped",
  "cancelled",
  "paused",
  "queued",
  "written",
] as const satisfies readonly TurnStatus[];

/** One step inside a Turn: what one agent answered. */
export interface TurnStep {
  readonly agent: string;
  readonly content: string;
}

export interface Turn {
  readonly id: string;
  /** The run that wrote it (`ExecutionOutput.runId`, `executionContext.executionId`); null for Turns before #238. */
  readonly runId: string | null;
  readonly threadId: string;
  /** The tenant of its thread (#261): `"default"` for a thread that names none. */
  readonly tenantId: string;
  /** The workflow's name. */
  readonly workflow: string;
  readonly createdAt: string;
  readonly task: string;
  readonly replyWith: string;
  readonly status: TurnStatus;
  readonly stopReason: string;
  readonly route: readonly string[];
  readonly steps: readonly TurnStep[];
  readonly costUsd: Usd;
  readonly promptVersion: string;
  readonly modelVersion: string;
  /** Id of the Turn this one replays, if any. */
  readonly replayOf: string | null;
  /** Declared config version and hash of the resolved config (null for runs before #78). */
  readonly configVersion: string | null;
  readonly configHash: string | null;
}

export type NewTurn = Omit<Turn, "id" | "createdAt">;

/** Who a caller expects a thread to belong to: the owner its write was made for, `undefined` for none. */
export interface ExpectedThread {
  readonly ownerId: string | undefined;
}

/** A memory note of consecutive turns of a thread (compaction). Never re-compacted. */
export interface Summary {
  readonly id: string;
  /** The thread it summarises: its tenant and its id (#261 S72: the thread's key). */
  readonly tenantId: string;
  readonly threadId: string;
  readonly workflow: string;
  /** The `@Memory` that wrote it (#1303): each keeps its own summaries of the thread. */
  readonly memory: string;
  readonly fromTurnId: string;
  readonly toTurnId: string;
  readonly turns: number;
  readonly text: string;
  readonly costUsd: Usd;
  readonly createdAt: string;
}

export interface NewSummary extends Omit<Summary, "id" | "createdAt"> {
  /**
   * The root execution that wrote it, before its first step: the store refuses the write with `ExecutionError.Erased` once
   * that tree's fence is erased, in the insert's own transaction, as `NewThread.rootExecutionId` says. Not stored. None: no
   * tree is checked.
   */
  readonly rootExecutionId?: string | undefined;
  /**
   * The first turn it summarises that no earlier summary covers (`fromTurnId` of a single summary is the thread's first): the
   * store writes nothing when it is gone or already covered. Not stored. None: only `toTurnId` is checked.
   */
  readonly firstNewTurnId?: string | undefined;
}

/**
 * Conversation memory: which turns are not yet summarised, and the summaries. A thread is named by
 * its key, its tenant and its id (#261 S72): the same id in two tenants is two threads.
 */
export interface MemoryStore {
  /** Turns of the thread after the compaction's last summary, oldest first. */
  readonly uncovered: (tenantId: string, threadId: string, memory: string) => Promise<Turn[]>;
  /** Up to `limit` turns right before `turnId`, oldest first; none when that turn is gone. */
  readonly before: (
    tenantId: string,
    threadId: string,
    turnId: string,
    limit: number,
  ) => Promise<Turn[]>;
  /** 1-based position of a turn among those the thread still holds: a pruned turn no longer counts, and is itself at 0. */
  readonly turnNumber: (tenantId: string, threadId: string, turnId: string) => Promise<number>;
  /**
   * Keeps a summary; `undefined`, and nothing written, when a turn it newly covers (`toTurnId`, `firstNewTurnId`) is gone or
   * already covered by a summary of the same memory — decided in the insert's own transaction, so two runs of a thread never
   * store the same turns twice.
   */
  readonly addSummary: (summary: NewSummary) => Promise<Summary | undefined>;
  /** The compaction's latest `limit` summaries of the thread, oldest first. */
  readonly latestSummaries: (
    tenantId: string,
    threadId: string,
    memory: string,
    limit: number,
  ) => Promise<Summary[]>;
  readonly summaryCount: (tenantId: string, threadId: string, memory: string) => Promise<number>;
}

/**
 * A thread to create (#261, #262 Q4): of a workflow in a tenant — its key is the tenant and the
 * id; with an `ownerId` only that owner may continue it; with a `threadId` it is the caller's own
 * id (one the tenant has already is kept as it is), else one is made.
 */
export interface NewThread {
  /** The workflow the thread belongs to. */
  readonly workflow: string;
  /** The tenant: with `threadId`, the thread's key. */
  readonly tenantId: string;
  /** The only owner who may continue it; none → anyone of the tenant. */
  readonly ownerId?: string | undefined;
  /** The caller's own id; none → a new one is made. */
  readonly threadId?: string | undefined;
  /**
   * The root execution the thread is created for (#1614: a queued root's ingress, its worker): the store refuses the write
   * with `ExecutionError.Erased` once that tree's fence is erased — the fence row seeded when absent, locked by its key alone
   * for the insert's transaction, then tested (ADR-0037; `ExecutionRecordRepository.createThread`) — so a late writer never
   * brings back the thread of an erased owner. None: no tree is checked.
   */
  readonly rootExecutionId?: string | undefined;
}

/** What changes when a paused Turn finishes. */
export type TurnOutcome = Pick<
  Turn,
  "replyWith" | "status" | "stopReason" | "route" | "steps" | "costUsd"
>;

/**
 * One resolved pause of an execution tree as the records keep it (#267 S107): the permanent log
 * behind `ExecutionRecord.pauses`. Turns know nothing of its shape: `record` is its JSON.
 */
export interface PauseAnswerEntry {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  /** The waiting step's idempotency key: one entry per pause. */
  readonly stepKey: string;
  /**
   * When the pause was asked: the log's order. A store writes it as `toISOString()` text (a raw
   * column sorts by it) and never hands a `Date` to a driver that would format it in local time.
   */
  readonly askedAt: Date;
  readonly record: string;
}

/** Whether the execution tree of a run has ended (`true`), or is live, paused or unknown (`false`). */
export type EndedRun = (tree: {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}) => Promise<boolean>;

/** Whether something other than the Turn still reads the outcome of a run from it (`true`): the Turn is then kept. */
export type PinnedRun = (tree: {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}) => Promise<boolean>;

/** The execution tree a root's Turn is the record of: its tenant and its run (the root's id). */
export interface TurnTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/**
 * Refuses a write of `writer` for an erased tree (#1471, #1614): throws `ExecutionError.Erased` when the tree's fence row is
 * erased. Called first inside the write's own transaction, on the backend of the lease store's fence rows; a Turn store off
 * that backend checks none.
 */
export type ErasedWriteGuard = (tree: TurnTree, writer: string) => void;

/** Durable memory of runs: threads, Turns, their quality scores and conversation summaries. */
export interface TurnStore extends MemoryStore, BuildStore, OpenRootStore {
  /** Runs `work` on the store's own database (#1471: the erasure of its tables). */
  readonly onDatabase?: <T>(work: (database: DatabaseSync) => T) => T;
  /** A new thread (`NewThread`); its id. */
  readonly createThread: (thread: NewThread) => Promise<string>;
  /** Whether the tenant has the thread: another tenant's thread does not exist for it. */
  readonly hasThread: (bundle: string, tenantId: string, threadId: string) => Promise<boolean>;
  /** The thread's owner (`owner: undefined` = created without one); `undefined` = no such thread. */
  readonly threadOwner: (
    bundle: string,
    tenantId: string,
    threadId: string,
  ) => Promise<{ readonly owner: string | undefined; readonly isSwept?: true } | undefined>;
  /**
   * Appends a record. With `expected` (review 0.1.4, C3) the thread's workflow and owner are compared with the Turn's workflow and
   * `expected.ownerId` (`undefined`: none) in the very write that keeps the record: another owner's thread is
   * `ExecutionError.ThreadOwnerMismatch`, one that is gone, swept or of another workflow `ExecutionError.UnknownThread` — nothing written.
   */
  readonly append: (
    turn: NewTurn,
    context?: StatusContext,
    expected?: ExpectedThread,
  ) => Promise<Turn>;
  /**
   * Appends the Turn only while its run (`turn.runId`, in its tenant) has none yet — one atomic step (#1614, ADR-0045): of an
   * ingress that queued a root and the worker that claimed it, whoever comes second finds the first's record and writes
   * nothing, so a run has one record and a late write never moves `running` or `answered` back to `queued`.
   * `isNew: false` and the record that is there when the run had one.
   */
  readonly appendIfRunAbsent: (
    turn: NewTurn,
    context?: StatusContext,
  ) => Promise<{ readonly turn: Turn; readonly isNew: boolean }>;
  /** Completes a paused Turn (same id) with its final outcome. */
  readonly complete: (
    turnId: string,
    outcome: TurnOutcome,
    context?: StatusContext,
  ) => Promise<void>;
  /**
   * Compare-and-set (#265 S66 h): writes the outcome only while the Turn's status is `expected`;
   * `true` when it did. Atomic, so a late write never replaces what another holder wrote since.
   */
  completeIfStatus(
    turnId: string,
    expected: TurnStatus,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean>;
  /**
   * Completes a Turn that is not over yet with its final outcome, only while `isInterrupted` says its tree (the Turn's
   * tenant and run) carries no stop or cancel mark and no lease of another holder than `lease` (#1850) — asked inside the write's own
   * transaction, so a mark or a take the same backend writes in a transaction of its own serializes with it (#1341b); none
   * given: a Turn store with no lease row beside it, no mark is seen. `false` when it refused: nothing written.
   */
  completeUnlessInterrupted(
    turnId: string,
    outcome: TurnOutcome,
    context?: StatusContext,
    lease?: FinishingLease,
    isInterrupted?: (tree: TurnTree, lease?: FinishingLease) => boolean,
  ): Promise<boolean>;
  /**
   * Completes a Turn that is not over yet with how its run ended without a finish (#1850: failed, cancelled, stopped), only while
   * `isLeaseLost` does not say that its tree is another holder's than `lease` — asked inside the write's own transaction, as in
   * `completeUnlessInterrupted`. A stop or cancel mark refuses nothing: this write carries it out. What became of it: `RecordEnd`.
   */
  completeUnderLease(
    turnId: string,
    outcome: TurnOutcome,
    context?: StatusContext,
    lease?: FinishingLease,
    isLeaseLost?: (tree: TurnTree, lease?: FinishingLease) => boolean,
  ): Promise<RecordEnd>;
  /** The last `limit` Turns of a thread (its tenant and id), oldest first. */
  readonly lastTurns: (tenantId: string, threadId: string, limit: number) => Promise<Turn[]>;
  readonly byIds: (ids: readonly string[]) => Promise<Turn[]>;
  /** Up to `limit` Turns with `status`, oldest first, after the Turn `after` (a page of them). */
  readonly byStatus: (status: TurnStatus, limit: number, after?: string) => Promise<Turn[]>;
  /** The latest Turn a run of the tenant wrote (#808); `undefined` when it wrote none. */
  readonly findByTenantIdAndRunId: (tenantId: string, runId: string) => Promise<Turn | undefined>;
  /** Keeps a resolved pause's entry once: a second one for its tenant and step key is ignored. */
  readonly appendPauseAnswer: (entry: PauseAnswerEntry) => Promise<void>;
  /**
   * Writes a pause's entry as *not taken* (I12): over an entry of its tenant, tree and step key,
   * which keeps its place in the order (`askedAt`, then kept order); a first entry when none is.
   */
  readonly markNotTaken: (entry: PauseAnswerEntry) => Promise<void>;
  /** The `record`s of a tree's entries, in the order asked (ties in the order kept). */
  readonly pauseAnswersOf: (tenantId: string, rootExecutionId: string) => Promise<string[]>;
  /**
   * Removes the idle threads of each workflow — last active before its cutoff — with their Turns,
   * summaries, owners and pause answers (#1303): the sweep of `@Memory({ ttl })`. A thread with a
   * Turn that is `running`, `paused` or `queued`, or of a run `isEnded` does not answer `true` for, is
   * never removed, nor one with a Turn that began since the cutoff, unless it is `written`, nor one whose
   * status changed since then (its history: a run that ended after a long pause) — all checked inside the removal. A thread's
   * activity never moves back: a write with an older time leaves it (#1609). The number of threads removed.
   */
  readonly deleteIdleThreads: (
    cutoffs: ReadonlyMap<string, Date>,
    isEnded: EndedRun,
  ) => Promise<number>;
  /**
   * Brings an active thread within its limits (#1661): first the summaries nobody reads go (of each of `compactions`
   * all but its newest `summaries`, of a memory that is none of them every one: name all the memories that write summaries), then the Turns `turnsPastLimits` names (ended, or `written`: never run), oldest first — those past every one of
   * `limits`, a size (`storedTurnBytes` of its Turns and `storedSummaryBytes` of its summaries), a number of Turns or both.
   * What is no limit (`assertKeptLimits`) is a `RangeError`, nothing removed.
   * The number counts the Turns a memory reads (`isReadableTurn`); the others are kept for the newest `maxTurns` of their own
   * kind, in the size the conversation leaves. Never removed: a Turn `running`, `paused` or `queued`, the newest one a memory
   * reads, the newest of all, and one of a run `isPinned` answers `true` for (asked before the removal; a Turn that ended is
   * final, so the answer cannot go stale the other way). Nor is a Turn a memory reads that one of
   * `compactions` has not summarised yet, checked in the prune itself: it stays past the limits, unless that compaction
   * `isSkipped`; `unsummarised` counts those that went.
   */
  readonly pruneThreadTurns: (
    tenantId: string,
    threadId: string,
    limits: readonly KeptHistoryLimit[],
    compactions?: readonly KeptSummaries[],
    isPinned?: PinnedRun,
  ) => Promise<PrunedTurns>;
  /** The thread's status history (#1341d), oldest first: written in the transaction of each status change. */
  readonly statusHistory: (
    thread: Pick<Turn, "tenantId" | "threadId">,
  ) => Promise<readonly ThreadStatusTransition[]>;
  /** Removes the thread's status history (#1341d): its tree was forgotten and no history is kept. */
  readonly forgetStatusHistory: (tenantId: string, threadId: string) => Promise<void>;
  readonly close: () => void;
}

/**
 * What a run reads and writes of its records: the store without its own `close`, recovery's look-up
 * and the pause answer log (`ExecutionRecordRepository` types it).
 */
export type TurnRecords = Omit<
  TurnStore,
  | "close"
  | "byStatus"
  | "deleteIdleThreads"
  | "appendPauseAnswer"
  | "markNotTaken"
  | "pauseAnswersOf"
  | "statusHistory"
  // the build store is the repository's `builds` (#1465), not a method of every record call site
  | keyof BuildStore
>;
