import type { ProbedTree } from "./tree-data-probe.js";
import * as TurnErase from "./turn-store-erase.js";
import { scopeKeysOf } from "./in-memory-erase.js";
import type { ErasureReach, ErasureScope, StoreErasure } from "./execution-erasure.js";
import { ActorTurnRecords } from "./actor-turn-records.js";
import type { ErasureTarget } from "./execution-erasure.js";
import type { ScopeKeys } from "./sqlite/sqlite-erase-by-map.js";
import type { DataMap } from "./data-map.js";
import { inMemoryTurnStoreOf } from "./in-memory-answer-guard.js";
import { EXECUTION_RECORD_DATA_MAP } from "./store-data-maps.js";
import { assertPauseAnswerInstants } from "./pause-answer-instants.js";
import { statusPageOf, type ExecutionRecordStatusQuery } from "./execution-record-status-page.js";
import { ExecutionRecordRepository } from "./execution-record-contract.js";
import type { Page } from "../app/page.js";
export { ExecutionRecordRepository, type ExecutionRecordStatusQuery };
import {
  type BuildStore,
  pauseAnswerEntryOf,
  type NewSummary,
  type PrunedTurns,
  type OpenRoot,
  type RecordEnd,
  type Summary,
  type ThreadStatusTransition,
  type Turn,
  type TurnStore,
} from "../turns/index.js";
import { IN_MEMORY_DATABASE, InMemoryDatabase } from "./in-memory-database.js";
import { childDemandRootsIn, countingUnleasedRoots } from "./in-memory-demand.js";
import type { ChildDemandRootState, DemandQuery, UnleasedRootCounts } from "./wake-demand.js";
import { NO_GUARD, type TreeEndGuard } from "./finishing-lease.js";
import { inMemoryEndGuardOf } from "./in-memory-tree-fence.js";
import type { StoreDescriptor } from "./execution-lease-contract.js";
import type { EndedTree } from "./execution-audit-log.repository.js";
import { Injectable } from "../components/decorators.js";
import type { PauseAnswerRecord } from "../flow/runtime/execution-record.js";
import { Clock, IdGenerator, StoreClock, lazyLoad } from "./clock.js";

export type { NewThread } from "../turns/index.js";

export { ExecutionRecordStatus } from "./execution-record-status.js";

/** What a pause answer is saved by: its tenant, its tree and the entry. */
export type AnswerArgs = Parameters<ExecutionRecordRepository["savePauseAnswer"]>;

/** What an end is written with. */
type EndArgs = Parameters<ExecutionRecordRepository["completeUnderLease"]>;

/** The records kept in a Turn store: what the built-in default and the SQLite ones build on. */
export class TurnStoreRecordRepository extends ActorTurnRecords {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_RECORD_DATA_MAP;

  /**
   * `guard` reads a tree's stop and cancel marks and its lease on the lease store's backend, inside the
   * Turn store's write (#1341b); a Turn store off that backend sees none (`NO_GUARD`).
   */
  constructor(
    protected readonly store: TurnStore,
    private readonly guard: TreeEndGuard = NO_GUARD,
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

  createThread(...args: Parameters<TurnStore["createThread"]>): Promise<string> {
    return this.store.createThread(...args);
  }
  hasThread(workflow: string, tenantId: string, threadId: string): Promise<boolean> {
    return this.store.hasThread(workflow, tenantId, threadId);
  }
  threadOwner(...args: Parameters<TurnStore["threadOwner"]>): ReturnType<TurnStore["threadOwner"]> {
    return this.store.threadOwner(...args);
  }
  append(...call: Parameters<TurnStore["append"]>): Promise<Turn> {
    return this.store.append(...call);
  }
  appendIfRunAbsent(
    ...args: Parameters<TurnStore["appendIfRunAbsent"]>
  ): ReturnType<TurnStore["appendIfRunAbsent"]> {
    return this.store.appendIfRunAbsent(...args);
  }
  complete(...args: Parameters<TurnStore["complete"]>): Promise<void> {
    return this.store.complete(...args);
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
  completeUnlessInterrupted(...end: EndArgs): Promise<boolean> {
    const [turnId, outcome, context, lease] = end;
    const { isInterrupted } = this.guard;
    return this.store.completeUnlessInterrupted(turnId, outcome, context, lease, isInterrupted);
  }
  completeUnderLease(...end: EndArgs): Promise<RecordEnd> {
    const [turnId, outcome, context, lease] = end;
    return this.store.completeUnderLease(turnId, outcome, context, lease, this.guard.isLeaseLost);
  }
  lastTurns(tenantId: string, threadId: string, limit: number): Promise<Turn[]> {
    return this.store.lastTurns(tenantId, threadId, limit);
  }
  findOpenRootsByThread(tenantId: string, threadId: string): Promise<readonly OpenRoot[]> {
    return this.store.findOpenRootsByThread(tenantId, threadId);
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
  pruneThreadTurns(...args: Parameters<TurnStore["pruneThreadTurns"]>): Promise<PrunedTurns> {
    return this.store.pruneThreadTurns(...args);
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
  addSummary(summary: NewSummary): Promise<Summary | undefined> {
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
@Injectable({ deps: [Clock, IdGenerator, IN_MEMORY_DATABASE, StoreClock] })
export class InMemoryExecutionRecordRepository extends TurnStoreRecordRepository {
  static override readonly store: StoreDescriptor = { backend: "in-memory" };

  readonly #database: InMemoryDatabase;
  readonly #clock: Clock;
  readonly #unleasedRoots: (query?: DemandQuery) => Promise<UnleasedRootCounts>;

  constructor(
    clock: Clock,
    idGenerator: IdGenerator,
    database: InMemoryDatabase = new InMemoryDatabase(),
    storeClock: Pick<Clock, "now"> = clock,
  ) {
    super(
      inMemoryTurnStoreOf(database, clock, idGenerator, storeClock),
      // the marks are the in-memory lease store's, read in the finish's synchronous step (#1341b)
      inMemoryEndGuardOf(database),
      (scope) => scopeKeysOf(database, scope),
      database,
    );
    this.#database = database;
    this.#clock = clock;
    this.#unleasedRoots = countingUnleasedRoots(database, clock, this.store);
  }

  override countUnleasedRunningRoots(query?: DemandQuery): Promise<UnleasedRootCounts> {
    return this.#unleasedRoots(query);
  }
  override filterChildDemandRoots(
    ...args: Parameters<NonNullable<ExecutionRecordRepository["filterChildDemandRoots"]>>
  ): Promise<readonly ChildDemandRootState[]> {
    return Promise.resolve(childDemandRootsIn(this.#database, this.#clock.now(), ...args));
  }

  override async holdsDataOf(tree: ProbedTree): Promise<boolean> {
    return (await super.holdsDataOf(tree)) || TurnErase.heldInStatusHistory(this.#database, tree);
  }
  override eraseData(target: ErasureTarget): Promise<StoreErasure> {
    return TurnErase.eraseWithHistory(this.store, this.#database, target, () =>
      super.eraseData(target),
    );
  }
}
