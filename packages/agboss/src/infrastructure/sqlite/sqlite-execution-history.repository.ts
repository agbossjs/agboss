import { owedRecordOf } from "../execution-history-owed.js";
import type { StoreDescriptor } from "../execution-lease-contract.js";
import { refusedIfGone } from "./sqlite-erasure-late.js";
import { stepOf } from "../in-memory-step.js";
import { scrubbingOn } from "./sqlite-scrub.js";
import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
import type { DataMap } from "../data-map.js";
import { EXECUTION_HISTORY_DATA_MAP } from "../service-data-maps.js";
import { z } from "zod";
import { Injectable } from "../../components/decorators.js";
import {
  ExecutionHistoryRepository,
  type ExecutionAnomalyMark,
  type ExecutionFeedbackEntry,
  type ExecutionSteerEntry,
  type OwedEffectsReport,
  type ExecutionHistoryRecord,
} from "../execution-history.repository.js";
import {
  historyLimitOf,
  historyPositionOf,
  historyCursorOf,
  positionOfRecord,
  type ExecutionHistorySearch,
} from "../execution-history-search.js";
import type { Page } from "../../app/page.js";
import {
  markedRecordOf,
  savedOverStored,
  steeredRecordOf,
} from "../execution-history-compaction.js";
import { executionHistoryRecordOfJson } from "../stored-history.js";
import { parsedStoredJson } from "../stored-step.js";
import { idsOfColumns, readStoredRow } from "../../core/stored-json.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { compactRows } from "./sqlite-history-compaction.js";
import { deleteExpiredRows } from "./sqlite-history-expiry.js";
import { columnsOf, whereOf } from "./sqlite-history-columns.js";
import { ActorShape, actorIdsOf } from "../../core/actors/actor-shapes.js";
import { HISTORY_ACTORS, actorsOf } from "../../core/actors/sqlite-actors.js";
import { anonymisingHistory, bindingKeyring } from "./sqlite-actor-stores.js";

const Row = z.object({ execution_id: z.string().optional(), record: z.string() });

const ORDER = "ORDER BY started_ms, tenant_id, execution_id";

/** A row's record (written by `save`: the record as JSON). */
const recordOf = (row: unknown): ExecutionHistoryRecord => {
  const { execution_id: executionId, record } = readStoredRow({
    what: "execution history record",
    row,
    schema: Row,
    ids: (columns) => idsOfColumns(columns, { executionId: "execution_id" }),
  });
  return executionHistoryRecordOfJson(
    parsedStoredJson({ what: "execution history record", text: record, ids: { executionId } }),
  );
};

/**
 * `ExecutionHistoryRepository` on the application's SQLite file (#401 PR 1, #1030): one row per root
 * execution — its record as JSON beside the indexed columns it is found and paged by. A save and
 * an `appendFeedback` each run in one `BEGIN IMMEDIATE` transaction, so feedback and a finishing
 * save of one execution, in either order, both land. On the application's
 * `@DatabaseStorage({ driver: SqliteDriver({ path }) })`.
 */
@Injectable({ deps: [SqliteConnection] })
export class SqliteExecutionHistoryRepository extends ExecutionHistoryRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_HISTORY_DATA_MAP;
  static override readonly store: StoreDescriptor = { backend: "sqlite", sweepsByWorkflow: true };

  constructor(private readonly connection: SqliteConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  save(record: ExecutionHistoryRecord): Promise<void> {
    return stepOf(() => {
      this.connection.transaction(() => {
        refusedIfGone(this.connection.database, record, "saveExecutionHistory");
        this.#write(savedOverStored(record, this.#find(record.tenantId, record.executionId)));
      });
    });
  }

  appendFeedback(
    tenantId: string,
    executionId: string,
    entry: ExecutionFeedbackEntry,
  ): Promise<boolean> {
    return this.#merged(tenantId, executionId, (stored) => ({
      ...stored,
      feedback: [...stored.feedback, entry],
    }));
  }

  markAnomaly(tenantId: string, executionId: string, mark: ExecutionAnomalyMark): Promise<boolean> {
    return this.#merged(tenantId, executionId, (stored) => markedRecordOf(stored, mark));
  }

  recordSteer(tenantId: string, executionId: string, entry: ExecutionSteerEntry): Promise<boolean> {
    return this.#merged(tenantId, executionId, (stored) => steeredRecordOf(stored, entry));
  }

  recordOwedEffects(tenantId: string, id: string, report: OwedEffectsReport): Promise<boolean> {
    return this.#merged(tenantId, id, (stored) => owedRecordOf(stored, report));
  }

  /** The stored record rewritten by `next` in one transaction; `false`, nothing written, without one or when it makes none. */
  #merged(
    tenantId: string,
    executionId: string,
    next: (stored: ExecutionHistoryRecord) => ExecutionHistoryRecord | undefined,
  ): Promise<boolean> {
    return Promise.resolve(
      this.connection.transaction(() => {
        const stored = this.#find(tenantId, executionId);
        const merged = stored === undefined ? undefined : next(stored);
        if (merged !== undefined) this.#write(merged);
        return merged !== undefined;
      }),
    );
  }

  compactPayloadsBefore(cutoff: Date, limit?: number): Promise<number> {
    // one transaction: each row's check and its write are one step, so a concurrent `appendFeedback` or `markAnomaly`
    // comes before it (the row is skipped) or after it (it adds to the compacted row)
    const { database } = this.connection;
    const write = (record: ExecutionHistoryRecord): void => {
      this.#write(record);
    };
    return Promise.resolve(
      this.connection.transaction(() => compactRows(database, cutoff, recordOf, write, limit)),
    );
  }

  deleteRunning(tenantId: string, executionId: string): Promise<boolean> {
    const { changes } = this.connection.database
      .prepare(
        "DELETE FROM execution_history WHERE tenant_id = ? AND execution_id = ? AND status = 'running'",
      )
      .run(tenantId, executionId);
    return Promise.resolve(Number(changes) > 0);
  }

  findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ExecutionHistoryRecord | undefined> {
    return Promise.resolve(this.#find(tenantId, executionId));
  }

  findAllByExecutionId(executionId: string): Promise<ExecutionHistoryRecord[]> {
    const rows = this.connection.database
      .prepare(`SELECT execution_id, record FROM execution_history WHERE execution_id = ? ${ORDER}`)
      .all(executionId);
    return Promise.resolve(rows.map(recordOf));
  }

  findAllByTenantIdAndThreadId(
    tenantId: string,
    threadId: string,
  ): Promise<ExecutionHistoryRecord[]> {
    const rows = this.connection.database
      .prepare(
        `SELECT execution_id, record FROM execution_history WHERE tenant_id = ? AND thread_id = ? ${ORDER}`,
      )
      .all(tenantId, threadId);
    return Promise.resolve(rows.map(recordOf));
  }

  query(search: ExecutionHistorySearch): Promise<Page<ExecutionHistoryRecord>> {
    // a cursor or a limit no page gave rejects the promise (a `RangeError`), it is never thrown at the call
    return stepOf(() => this.#page(search));
  }

  deleteExpired(cutoff: Date, cutoffsByWorkflow?: ReadonlyMap<string, Date>): Promise<number> {
    return stepOf(() => deleteExpiredRows(this.connection, cutoff, cutoffsByWorkflow));
  }

  #page(search: ExecutionHistorySearch): Page<ExecutionHistoryRecord> {
    const limit = historyLimitOf(search);
    const { clauses, parameters } = whereOf(search);
    if (search.cursor !== undefined) {
      const after = historyPositionOf(search.cursor);
      clauses.push("(started_ms, tenant_id, execution_id) > (?, ?, ?)");
      parameters.push(after.startedMilliseconds, after.tenantId, after.executionId);
    }
    const rows = this.connection.database
      .prepare(
        `SELECT execution_id, record FROM execution_history WHERE ${clauses.join(" AND ")} ${ORDER} LIMIT ?`,
      )
      .all(...parameters, limit + 1)
      .map(recordOf);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return rows.length > limit && last !== undefined
      ? { items, nextCursor: historyCursorOf(positionOfRecord(last)) }
      : { items };
  }

  #find(tenantId: string, executionId: string): ExecutionHistoryRecord | undefined {
    const row = this.connection.database
      .prepare(
        "SELECT execution_id, record FROM execution_history WHERE tenant_id = ? AND execution_id = ?",
      )
      .get(tenantId, executionId);
    return row === undefined ? undefined : recordOf(row);
  }

  #write(requested: ExecutionHistoryRecord): void {
    const { database } = this.connection;
    const actors = actorsOf(database);
    // an anonymised actor never comes back under its id (#1471)
    const record = actors.guard.value(requested.tenantId, ActorShape.History, requested);
    database
      .prepare(
        "INSERT OR REPLACE INTO execution_history VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(...columnsOf(record));
    const ids = actorIdsOf(ActorShape.History, record);
    actors.index(HISTORY_ACTORS, record.tenantId, [record.executionId], ids);
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, EXECUTION_HISTORY_DATA_MAP);

  /** Whether the file still holds data of an ended tree (#1689): its data map's keys, one read. */
  readonly holdsDataOf = probingOn(() => this.connection, EXECUTION_HISTORY_DATA_MAP);

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);

  readonly bindActorKeyring = bindingKeyring(() => this.connection);
  readonly anonymiseActor = anonymisingHistory(() => this.connection);
}

sqliteImplementation(SqliteExecutionHistoryRepository);
