import type { DataMap } from "../data-map.js";
import { EXECUTION_HISTORY_DATA_MAP } from "../service-data-maps.js";
import { z } from "zod";
import { Injectable } from "../../components/decorators.js";
import {
  ExecutionHistoryRepository,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
} from "../execution-history.repository.js";
import {
  historyLimitOf,
  historyPositionOf,
  historyCursorOf,
  routeSignatureOf,
  positionOfRecord,
  startedMillisecondsOf,
  type ExecutionHistorySearch,
} from "../execution-history-search.js";
import type { Page } from "../../app/page.js";
import { executionHistoryRecordOfJson } from "../stored-history.js";
import { parsedStoredJson } from "../stored-step.js";
import { idsOfColumns, readStoredRow } from "../../core/stored-json.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";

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

/** The columns a record is found by, beside its JSON. */
const columnsOf = (record: ExecutionHistoryRecord): readonly (string | number | null)[] => [
  record.tenantId,
  record.executionId,
  record.threadId,
  record.startedAt,
  startedMillisecondsOf(record.startedAt),
  record.endedAt ?? null,
  record.workflow.name,
  routeSignatureOf(record.path),
  record.status,
  record.feedback.length,
  record.anomalies.length,
  JSON.stringify(record),
];

/** The `WHERE` of a search (without its cursor) and its parameters. */
function whereOf(search: ExecutionHistorySearch): {
  readonly clauses: string[];
  readonly parameters: (string | number)[];
} {
  const clauses = ["started_ms >= ?", "started_ms < ?"];
  const parameters: (string | number)[] = [search.from.getTime(), search.to.getTime()];
  const add = (clause: string, ...values: (string | number)[]): void => {
    clauses.push(clause);
    parameters.push(...values);
  };
  if (search.tenantId !== undefined) add("tenant_id = ?", search.tenantId);
  if (search.workflow !== undefined) add("workflow = ?", search.workflow);
  if (search.routeSignature !== undefined) add("route = ?", search.routeSignature);
  if (search.status !== undefined)
    add(`status IN (${search.status.map(() => "?").join(", ")})`, ...search.status);
  if (search.hasFeedback !== undefined)
    add(search.hasFeedback ? "feedback_count > 0" : "feedback_count = 0");
  if (search.hasAnomaly !== undefined)
    add(search.hasAnomaly ? "anomaly_count > 0" : "anomaly_count = 0");
  return { clauses, parameters };
}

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

  constructor(private readonly connection: SqliteConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  save(record: ExecutionHistoryRecord): Promise<void> {
    this.connection.transaction(() => {
      const stored = this.#find(record.tenantId, record.executionId);
      const kept: ExecutionHistoryRecord =
        stored === undefined
          ? record
          : {
              ...record,
              startedAt: stored.startedAt,
              feedback: stored.feedback,
              anomalies: stored.anomalies,
            };
      this.#write(kept);
    });
    return Promise.resolve();
  }

  appendFeedback(
    tenantId: string,
    executionId: string,
    entry: ExecutionFeedbackEntry,
  ): Promise<boolean> {
    return Promise.resolve(
      this.connection.transaction(() => {
        const stored = this.#find(tenantId, executionId);
        if (stored === undefined) return false;
        this.#write({ ...stored, feedback: [...stored.feedback, entry] });
        return true;
      }),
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
    try {
      return Promise.resolve(this.#page(search));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  deleteExpired(cutoff: Date): Promise<number> {
    const { changes } = this.connection.database
      .prepare("DELETE FROM execution_history WHERE ended_at IS NOT NULL AND ended_at < ?")
      .run(cutoff.toISOString());
    return Promise.resolve(Number(changes));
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

  #write(record: ExecutionHistoryRecord): void {
    this.connection.database
      .prepare(
        "INSERT OR REPLACE INTO execution_history VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(...columnsOf(record));
  }
}

sqliteImplementation(SqliteExecutionHistoryRepository);
