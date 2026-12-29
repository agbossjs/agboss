import type { RecordEnd } from "../../turns/index.js";
import { scrubbingOn } from "./sqlite-scrub.js";
import { erasingOn } from "./sqlite-erase-by-map.js";
import type { ActorKeyring } from "../actor-keys.js";
import type { ActorAnonymisation, ErasureReach } from "../execution-erasure.js";
import { ANSWERS_ACTORS, TRANSITIONS_ACTORS, actorsOf } from "../../core/actors/sqlite-actors.js";
import { anonymisedOnSqlite } from "./sqlite-actor-anonymise.js";
import { reachedRuns, recordsHoldDataOf } from "../turn-store-erase.js";
import type { ProbedTree } from "../tree-data-probe.js";
import type { DataMap } from "../data-map.js";
import { EXECUTION_RECORD_DATA_MAP } from "../store-data-maps.js";
import type { Page } from "../../app/page.js";
import { Injectable } from "../../components/decorators.js";
import { ApplicationContext } from "../../flow/context/application-context.js";
import type { PauseAnswerRecord } from "../../flow/runtime/execution-record.js";
import {
  type BuildStore,
  type NewSummary,
  type NewThread,
  type PrunedTurns,
  type OpenRoot,
  type Summary,
  type Turn,
} from "../../turns/index.js";
import { Clock, IdGenerator, StoreClock } from "../clock.js";
import {
  ExecutionRecordRepository,
  TurnStoreRecordRepository,
  type ExecutionRecordStatusQuery,
} from "../execution-record.repository.js";
import type { StoreDescriptor } from "../execution-lease-contract.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { answeredUnlessGone } from "./sqlite-erasure-late.js";
import { sqliteTurnRecordsOf } from "./sqlite-record-turn-store.js";
import { servedBuildStore } from "./sqlite-served-builds.js";
import { childDemandRootsOf, unleasedRootsRead } from "./sqlite-wake-demand.js";
import type { ChildDemandRootState, DemandQuery, UnleasedRootCounts } from "../wake-demand.js";

/**
 * `ExecutionRecordRepository` on the application's SQLite file (#265, S32): threads, records,
 * scores, summaries and config snapshots in the Turn tables, migrated on first use — so
 * `agboss eval` / `replay` / `golden` and `--thread` see the records of earlier processes, and
 * recovery finds the roots a dead instance left `running`. Status writes that must not land late
 * are compare-and-set (`completeIfStatus`, one statement). A new thread's id comes from the
 * application's `IdGenerator` (#313). On the application's `@DatabaseStorage({ driver: SqliteDriver({ path }) })`.
 * A project subclasses it through public tokens only (#265 S70): `@Injectable({ deps:
 * [SqliteConnection, Clock, ApplicationContext, IdGenerator, StoreClock] })`, the same `deps` as this class.
 * It holds the Turn store privately and delegates every method to it (#895): the store's seam is
 * no public API.
 */
@Injectable({ deps: [SqliteConnection, Clock, ApplicationContext, IdGenerator, StoreClock] })
export class SqliteExecutionRecordRepository extends ExecutionRecordRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_RECORD_DATA_MAP;
  static override readonly store: StoreDescriptor = { backend: "sqlite" };

  readonly #records: TurnStoreRecordRepository;
  readonly #builds: BuildStore;

  constructor(
    private readonly connection: SqliteConnection,
    private readonly clock: Clock,
    applicationContext: ApplicationContext,
    idGenerator: IdGenerator,
    /** The leases' clock, as the lease store has it: a build's lease token is checked by it (#1614). */
    storeClock: Pick<StoreClock, "now"> = connection.storeClock,
  ) {
    super();
    this.#records = sqliteTurnRecordsOf(connection, clock, idGenerator, storeClock);
    this.#builds = servedBuildStore(this.#records.builds, connection);
  }

  /** Two reads of the roots' indexes in one synchronous step, by this process's clock, as the file's lease rows are written. */
  override countUnleasedRunningRoots(query?: DemandQuery): Promise<UnleasedRootCounts> {
    return unleasedRootsRead(this.connection, this.clock, query);
  }
  override filterChildDemandRoots(
    ...args: Parameters<NonNullable<ExecutionRecordRepository["filterChildDemandRoots"]>>
  ): Promise<readonly ChildDemandRootState[]> {
    return Promise.resolve(
      childDemandRootsOf(this.connection.database, this.clock.now().getTime(), ...args),
    );
  }
  ping(): Promise<void> {
    return this.connection.ping();
  }
  createThread(t: NewThread): Promise<string> {
    return this.#records.createThread(t);
  }
  hasThread(w: string, t: string, th: string): Promise<boolean> {
    return this.#records.hasThread(w, t, th);
  }

  threadOwner(
    ...args: Parameters<ExecutionRecordRepository["threadOwner"]>
  ): ReturnType<ExecutionRecordRepository["threadOwner"]> {
    return this.#records.threadOwner(...args);
  }

  append(...call: Parameters<ExecutionRecordRepository["append"]>): Promise<Turn> {
    return this.#records.append(...call);
  }
  appendIfRunAbsent(
    ...args: Parameters<ExecutionRecordRepository["appendIfRunAbsent"]>
  ): ReturnType<ExecutionRecordRepository["appendIfRunAbsent"]> {
    return this.#records.appendIfRunAbsent(...args);
  }
  complete(...args: Parameters<ExecutionRecordRepository["complete"]>): Promise<void> {
    return this.#records.complete(...args);
  }
  statusHistory(
    ...args: Parameters<ExecutionRecordRepository["statusHistory"]>
  ): ReturnType<ExecutionRecordRepository["statusHistory"]> {
    return this.#records.statusHistory(...args);
  }
  forgetStatusHistory(tenantId: string, threadId: string): Promise<void> {
    return this.#records.forgetStatusHistory(tenantId, threadId);
  }

  completeIfStatus(
    ...args: Parameters<ExecutionRecordRepository["completeIfStatus"]>
  ): Promise<boolean> {
    return this.#records.completeIfStatus(...args);
  }

  completeUnlessInterrupted(
    ...args: Parameters<ExecutionRecordRepository["completeUnlessInterrupted"]>
  ): Promise<boolean> {
    return this.#records.completeUnlessInterrupted(...args);
  }

  completeUnderLease(
    ...args: Parameters<ExecutionRecordRepository["completeUnderLease"]>
  ): Promise<RecordEnd> {
    return this.#records.completeUnderLease(...args);
  }

  lastTurns(tenantId: string, threadId: string, limit: number): Promise<Turn[]> {
    return this.#records.lastTurns(tenantId, threadId, limit);
  }

  findOpenRootsByThread(tenantId: string, threadId: string): Promise<readonly OpenRoot[]> {
    return this.#records.findOpenRootsByThread(tenantId, threadId);
  }

  byIds(ids: readonly string[]): Promise<Turn[]> {
    return this.#records.byIds(ids);
  }

  findByStatus(query: ExecutionRecordStatusQuery): Promise<Page<Turn>> {
    return this.#records.findByStatus(query);
  }

  findByTenantIdAndRunId(tenantId: string, runId: string): Promise<Turn | undefined> {
    return this.#records.findByTenantIdAndRunId(tenantId, runId);
  }

  get builds(): BuildStore {
    return this.#builds;
  }

  uncovered(tenantId: string, threadId: string, compaction: string): Promise<Turn[]> {
    return this.#records.uncovered(tenantId, threadId, compaction);
  }

  before(tenantId: string, threadId: string, turnId: string, limit: number): Promise<Turn[]> {
    return this.#records.before(tenantId, threadId, turnId, limit);
  }

  turnNumber(tenantId: string, threadId: string, turnId: string): Promise<number> {
    return this.#records.turnNumber(tenantId, threadId, turnId);
  }

  addSummary(summary: NewSummary): Promise<Summary | undefined> {
    return this.#records.addSummary(summary);
  }

  latestSummaries(
    ...args: Parameters<ExecutionRecordRepository["latestSummaries"]>
  ): Promise<Summary[]> {
    return this.#records.latestSummaries(...args);
  }

  deleteIdleThreads(
    ...args: Parameters<ExecutionRecordRepository["deleteIdleThreads"]>
  ): Promise<number> {
    return this.#records.deleteIdleThreads(...args);
  }

  pruneThreadTurns(
    ...args: Parameters<ExecutionRecordRepository["pruneThreadTurns"]>
  ): Promise<PrunedTurns> {
    return this.#records.pruneThreadTurns(...args);
  }

  summaryCount(tenantId: string, threadId: string, compaction: string): Promise<number> {
    return this.#records.summaryCount(tenantId, threadId, compaction);
  }

  savePauseAnswer(
    ...args: Parameters<ExecutionRecordRepository["savePauseAnswer"]>
  ): Promise<void> {
    return answeredUnlessGone(this.connection, args, () => this.#records.savePauseAnswer(...args));
  }

  markPauseAnswerNotTaken(
    ...args: Parameters<ExecutionRecordRepository["markPauseAnswerNotTaken"]>
  ): Promise<void> {
    return answeredUnlessGone(this.connection, args, () =>
      this.#records.markPauseAnswerNotTaken(...args),
    );
  }

  findPauseAnswersByTenantIdAndRootExecutionId(
    ...args: Parameters<ExecutionRecordRepository["findPauseAnswersByTenantIdAndRootExecutionId"]>
  ): Promise<PauseAnswerRecord[]> {
    return this.#records.findPauseAnswersByTenantIdAndRootExecutionId(...args);
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, EXECUTION_RECORD_DATA_MAP);

  /** Whether the file still holds data of an ended tree (#1689): its data map's keys, one read. */
  readonly holdsDataOf = (tree: ProbedTree): Promise<boolean> =>
    this.connection.serve(() => recordsHoldDataOf(this.connection.database, tree));

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);

  /** The key the write guard works under (#1471). */
  readonly bindActorKeyring = (keyring: ActorKeyring | undefined): void => {
    actorsOf(this.connection.database).keyring = keyring;
  };

  /** Replaces the actor in the pause answers and the thread status history, found by the actor index (#1471). */
  readonly anonymiseActor = (
    request: ActorAnonymisation,
  ): Promise<Readonly<Record<string, number>>> =>
    anonymisedOnSqlite(this.connection, [ANSWERS_ACTORS, TRANSITIONS_ACTORS], request);

  /** The runs the scope reaches through the thread-owner and turn tables (#1471): trees whose fence row has no keys. */
  reachOfScope(
    ...args: Parameters<ErasureReach["reachOfScope"]>
  ): ReturnType<ErasureReach["reachOfScope"]> {
    return reachedRuns({ onDatabase: (work) => work(this.connection.database) }, ...args);
  }
}

sqliteImplementation(SqliteExecutionRecordRepository);
