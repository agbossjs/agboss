import type { ProbedTree } from "./tree-data-probe.js";
import * as TurnErase from "./turn-store-erase.js";
import { scopeKeysOf } from "./in-memory-erase.js";
import type { ErasureReach, ErasureScope, ErasureTarget } from "./execution-erasure.js";
import type { StoreErasure } from "./execution-erasure.js";
import { ActorTurnRecords } from "./actor-turn-records.js";
import type { ScopeKeys } from "./sqlite/sqlite-erase-by-map.js";
import type { DataMap } from "./data-map.js";
import { refusingAnswersOfGoneTrees } from "./in-memory-answer-guard.js";
import { EXECUTION_RECORD_DATA_MAP } from "./store-data-maps.js";
import { assertPauseAnswerInstants } from "./pause-answer-instants.js";
import { statusPageOf, type ExecutionRecordStatusQuery } from "./execution-record-status-page.js";
import { ExecutionRecordRepository } from "./execution-record-contract.js";
import type { Page } from "../app/page.js";

export { ExecutionRecordRepository } from "./execution-record-contract.js";
export type { ExecutionRecordStatusQuery } from "./execution-record-status-page.js";
import {
  createSqliteTurnStore,
  type BuildStore,
  memoryStatusLog,
  pauseAnswerEntryOf,
  type NewSummary,
  type NewTurn,
  type NewThread,
  type StatusContext,
  type StatusLog,
  type Summary,
  type ThreadStatusTransition,
  type Turn,
  type TurnOutcome,
  type TurnStore,
  type TurnTree,
} from "../turns/index.js";
import { IN_MEMORY_DATABASE, InMemoryDatabase } from "./in-memory-database.js";
import type { PinnedRun } from "../turns/index.js";
import { inMemoryInterruptedOf } from "./in-memory-tree-fence.js";
import { refusedIfGoneInMemory } from "./in-memory-erasure-late.js";
import type { EndedTree } from "./execution-audit-log.repository.js";
import { Injectable } from "../components/decorators.js";
import type { PauseAnswerRecord } from "../flow/runtime/execution-record.js";
import { Clock, IdGenerator, lazyLoad, mintedThreadIdsOf } from "./clock.js";

export type { NewThread } from "../turns/index.js";

export { ExecutionRecordStatus } from "./execution-record-status.js";

/** What a pause answer is saved by: its tenant, its tree and the entry. */
export type AnswerArgs = Parameters<ExecutionRecordRepository["savePauseAnswer"]>;

/** A Turn store with no lease row beside it: no tree's mark is visible to its writes. */
const NO_MARKS = (): boolean => false;

/** The records kept in a Turn store: what the built-in default and the SQLite ones build on. */
export class TurnStoreRecordRepository extends ActorTurnRecords {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_RECORD_DATA_MAP;

  /**
   * `isInterrupted` reads a tree's stop and cancel marks on the lease store's backend, inside the
   * Turn store's write (#1341b); a Turn store off that backend sees none (`NO_MARKS`).
   */
  constructor(
    protected readonly store: TurnStore,
    private readonly isInterrupted: (tree: TurnTree) => boolean = NO_MARKS,
    private readonly scopeKeys?: (scope: ErasureScope) => ScopeKeys,
    memory?: InMemoryDatabase,
  ) {
    super(memory);
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  eraseData(target: ErasureTarget): Promise<StoreErasure> {
    return TurnErase.erasedTurns(this.store, target, this.scopeKeys?.(target.scope));
  }

  /** Whether the Turn store holds data of an ended tree (#1689): its tables by the record map's keys; a store it cannot read holds. */
  holdsDataOf(tree: ProbedTree): Promise<boolean> {
    return TurnErase.heldInTurns(this.store, tree);
  }

  /** The runs the scope reaches through the thread-owner and turn tables (#1471): trees whose fence row has no keys. */
  reachOfScope(
    ...args: Parameters<ErasureReach["reachOfScope"]>
  ): ReturnType<ErasureReach["reachOfScope"]> {
    return TurnErase.reachedRuns(this.store, ...args);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  createThread(thread: NewThread): Promise<string> {
    return this.store.createThread(thread);
  }
  hasThread(workflow: string, tenantId: string, threadId: string): Promise<boolean> {
    return this.store.hasThread(workflow, tenantId, threadId);
  }
  threadOwner(...args: Parameters<TurnStore["threadOwner"]>): ReturnType<TurnStore["threadOwner"]> {
    return this.store.threadOwner(...args);
  }
  append(turn: NewTurn, context?: StatusContext): Promise<Turn> {
    return this.store.append(turn, context);
  }
  appendIfRunAbsent(
    turn: NewTurn,
    context?: StatusContext,
  ): Promise<{ readonly turn: Turn; readonly isNew: boolean }> {
    return this.store.appendIfRunAbsent(turn, context);
  }
  complete(turnId: string, outcome: TurnOutcome, context?: StatusContext): Promise<void> {
    return this.store.complete(turnId, outcome, context);
  }
  statusHistory(tenantId: string, threadId: string): Promise<readonly ThreadStatusTransition[]> {
    return this.store.statusHistory({ tenantId, threadId });
  }
  forgetStatusHistory(tenantId: string, threadId: string): Promise<void> {
    return this.store.forgetStatusHistory(tenantId, threadId);
  }
  completeIfStatus(...args: Parameters<TurnStore["completeIfStatus"]>): Promise<boolean> {
    return this.store.completeIfStatus(...args);
  }
  completeUnlessInterrupted(
    turnId: string,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean> {
    return this.store.completeUnlessInterrupted(turnId, outcome, context, this.isInterrupted);
  }
  lastTurns(tenantId: string, threadId: string, limit: number): Promise<Turn[]> {
    return this.store.lastTurns(tenantId, threadId, limit);
  }
  byIds(ids: readonly string[]): Promise<Turn[]> {
    return this.store.byIds(ids);
  }
  async findByStatus(query: ExecutionRecordStatusQuery): Promise<Page<Turn>> {
    return statusPageOf(query, (limit, after) => this.store.byStatus(query.status, limit, after));
  }
  findByTenantIdAndRunId(tenantId: string, runId: string): Promise<Turn | undefined> {
    return this.store.findByTenantIdAndRunId(tenantId, runId);
  }
  deleteIdleThreads(cutoffs: ReadonlyMap<string, Date>, isEnded: EndedTree): Promise<number> {
    return this.store.deleteIdleThreads(cutoffs, isEnded);
  }
  pruneThreadTurns(
    tenantId: string,
    threadId: string,
    keepLatest: number,
    compactions?: readonly string[],
    isPinned?: PinnedRun,
  ): Promise<number> {
    return this.store.pruneThreadTurns(tenantId, threadId, keepLatest, compactions, isPinned);
  }
  get builds(): BuildStore {
    return this.store;
  }
  uncovered(tenantId: string, threadId: string, memory: string): Promise<Turn[]> {
    return this.store.uncovered(tenantId, threadId, memory);
  }
  before(tenantId: string, threadId: string, turnId: string, limit: number): Promise<Turn[]> {
    return this.store.before(tenantId, threadId, turnId, limit);
  }
  turnNumber(tenantId: string, threadId: string, turnId: string): Promise<number> {
    return this.store.turnNumber(tenantId, threadId, turnId);
  }
  addSummary(summary: NewSummary): Promise<Summary> {
    return this.store.addSummary(summary);
  }
  latestSummaries(...args: Parameters<TurnStore["latestSummaries"]>): Promise<Summary[]> {
    return this.store.latestSummaries(...args);
  }
  summaryCount(tenantId: string, threadId: string, memory: string): Promise<number> {
    return this.store.summaryCount(tenantId, threadId, memory);
  }
  // async: an Invalid Date in the answer rejects, it never throws before the promise exists
  async savePauseAnswer(...args: AnswerArgs): Promise<void> {
    assertPauseAnswerInstants(args[2]);
    await this.store.appendPauseAnswer(pauseAnswerEntryOf(...args));
  }
  async markPauseAnswerNotTaken(...args: AnswerArgs): Promise<void> {
    assertPauseAnswerInstants(args[2]);
    await this.store.markNotTaken(pauseAnswerEntryOf(...args));
  }
  async findPauseAnswersByTenantIdAndRootExecutionId(
    ...args: Parameters<TurnStore["pauseAnswersOf"]>
  ): Promise<PauseAnswerRecord[]> {
    const records = await this.store.pauseAnswersOf(...args);
    const { pauseAnswerRecordOfJson } = await lazyLoad(import("./pause-answer-log.js"));
    return records.map(pauseAnswerRecordOfJson);
  }
}

/**
 * The built-in default: the records in an in-memory database of this application instance — lost
 * on restart, never written to disk; a new thread's id from the application's `IdGenerator`.
 */
@Injectable({ deps: [Clock, IdGenerator, IN_MEMORY_DATABASE] })
export class InMemoryExecutionRecordRepository extends TurnStoreRecordRepository {
  readonly #database: InMemoryDatabase;

  constructor(
    clock: Clock,
    idGenerator: IdGenerator,
    database: InMemoryDatabase = new InMemoryDatabase(),
  ) {
    const log: StatusLog = memoryStatusLog(database.statusTransitions, database.actors.guard);
    const threadIds = mintedThreadIdsOf(idGenerator);
    const now = (): Date => clock.now();
    // the in-memory lease store's marks: a tree that is gone takes no thread, record, summary or stamp (#1614, #1471)
    const store = createSqliteTurnStore(":memory:", now, threadIds, log, (tree, writer) => {
      refusedIfGoneInMemory(database, tree, writer);
    });
    super(
      refusingAnswersOfGoneTrees(store, database),
      // the marks are the in-memory lease store's, read in the finish's synchronous step (#1341b)
      inMemoryInterruptedOf(database),
      (scope) => scopeKeysOf(database, scope),
      database,
    );
    this.#database = database;
  }

  /** The turn tables, and the thread status history this instance keeps beside them (#1689). */
  override async holdsDataOf(tree: ProbedTree): Promise<boolean> {
    return (await super.holdsDataOf(tree)) || TurnErase.heldInStatusHistory(this.#database, tree);
  }

  /** The turn tables' erasure, and the thread status history of the threads it reached. */
  override async eraseData(target: ErasureTarget): Promise<StoreErasure> {
    const owned = TurnErase.ownedThreadsOf(this.store, target.scope);
    return TurnErase.withErasedHistory(
      this.#database,
      target,
      await super.eraseData(target),
      owned,
    );
  }
}
