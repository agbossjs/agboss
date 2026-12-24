import type { DataMap } from "../data-map.js";
import { EXECUTION_STREAM_DATA_MAP } from "../execution-stream-data-map.js";
import { Injectable } from "../../components/decorators.js";
import type { EndedTree } from "../execution-audit-log.repository.js";
import {
  checkedCount,
  checkedMaxEvents,
  ExecutionStreamRepository,
  type ExecutionStreamAppendOptions,
  type ExecutionStreamSlice,
  type ExecutionStreamTreeKey,
  type SequencedExecutionEvent,
} from "../execution-stream.repository.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import { lazyLoad } from "../clock.js";
import { stepOf } from "../in-memory-step.js";
import { eventOf, HeadRow, TreeRow } from "./sqlite-execution-stream-rows.js";
import { refusedIfErased, refusedIfGone } from "./sqlite-erasure-late.js";
import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { scrubbingOn } from "./sqlite-scrub.js";

/**
 * `ExecutionStreamRepository` on the application's SQLite file (#1613): a head row per tree and one row per event, the
 * event as JSON beside the columns an erasure and a reader select by. `appendBatch` is one `BEGIN IMMEDIATE` transaction —
 * the erased check, the head's last sequence, the inserts and the trim are one step, so two writers (two instances,
 * two connections) never get one sequence and a tree erased in between is never written. On the application's
 * `@DatabaseStorage({ driver: SqliteDriver({ path }) })`. It has no `watchTree`: a reader polls on its `Clock`.
 */
@Injectable({ deps: [SqliteConnection] })
export class SqliteExecutionStreamRepository extends ExecutionStreamRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_STREAM_DATA_MAP;

  constructor(private readonly connection: SqliteConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  appendBatch(
    tree: ExecutionStreamTreeKey,
    events: readonly Omit<SequencedExecutionEvent, "sequence">[],
    options: ExecutionStreamAppendOptions,
  ): Promise<number> {
    return stepOf(() => {
      const max = checkedMaxEvents(options.maxEventsPerTree);
      return this.connection.transaction(() => this.#appended(tree, events, max, options));
    });
  }

  #appended(
    tree: ExecutionStreamTreeKey,
    events: readonly Omit<SequencedExecutionEvent, "sequence">[],
    max: number,
    options: ExecutionStreamAppendOptions,
  ): number {
    const { database } = this.connection;
    refusedIfGone(database, tree, "appendExecutionStream");
    const head = database
      .prepare(
        "SELECT first_seq, last_seq, is_terminal FROM execution_stream_heads WHERE tenant_id = ? AND root_execution_id = ?",
      )
      .get(tree.tenantId, tree.rootExecutionId);
    const stored = head === undefined ? undefined : HeadRow.parse(head);
    const insert = database.prepare(
      `INSERT INTO execution_stream_events (tenant_id, root_execution_id, thread_id, owner_id, seq,
         execution_id, parent_execution_id, workflow, at, event) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let last = stored?.last_seq ?? 0;
    for (const event of events) {
      last += 1;
      insert.run(
        tree.tenantId,
        tree.rootExecutionId,
        tree.threadId,
        tree.ownerId ?? null,
        last,
        event.executionId,
        event.parentExecutionId ?? null,
        event.workflow,
        event.at,
        JSON.stringify(event.event),
      );
    }
    const kept = Math.max(0, last - max);
    database
      .prepare(
        "DELETE FROM execution_stream_events WHERE tenant_id = ? AND root_execution_id = ? AND seq <= ?",
      )
      .run(tree.tenantId, tree.rootExecutionId, kept);
    const at = Math.max(0, ...events.map((event) => Date.parse(event.at) || 0));
    this.#headWritten(
      tree,
      { first: Math.max(stored?.first_seq ?? 1, kept + 1), last, at },
      options,
    );
    return last;
  }

  #headWritten(
    tree: ExecutionStreamTreeKey,
    sequences: { readonly first: number; readonly last: number; readonly at: number },
    options: ExecutionStreamAppendOptions,
  ): void {
    this.connection.database
      .prepare(
        `INSERT INTO execution_stream_heads (tenant_id, root_execution_id, thread_id, owner_id, first_seq,
           last_seq, is_terminal, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
           owner_id = COALESCE(execution_stream_heads.owner_id, excluded.owner_id),
           first_seq = excluded.first_seq, last_seq = excluded.last_seq,
           is_terminal = excluded.is_terminal,
           updated_at = MAX(execution_stream_heads.updated_at, excluded.updated_at),
           expires_at = COALESCE(excluded.expires_at, execution_stream_heads.expires_at)`,
      )
      .run(
        tree.tenantId,
        tree.rootExecutionId,
        tree.threadId,
        tree.ownerId ?? null,
        sequences.first,
        sequences.last,
        options.isTerminal === true ? 1 : 0,
        sequences.at,
        options.expiresAt?.getTime() ?? null,
      );
  }

  readAfter(
    tree: ExecutionTree,
    afterSequence: number,
    limit: number,
  ): Promise<ExecutionStreamSlice | undefined> {
    return stepOf(() => {
      checkedCount("afterSequence", afterSequence, 0);
      checkedCount("limit", limit, 1);
      // one transaction: the erased check, the head and the events are read at one moment
      return this.connection.transaction(() => {
        const { database } = this.connection;
        refusedIfErased(database, tree, "readExecutionStream");
        const head = database
          .prepare(
            "SELECT first_seq, last_seq, is_terminal FROM execution_stream_heads WHERE tenant_id = ? AND root_execution_id = ?",
          )
          .get(tree.tenantId, tree.rootExecutionId);
        if (head === undefined) return undefined;
        const stored = HeadRow.parse(head);
        const rows = database
          .prepare(
            `SELECT seq, at, tenant_id, root_execution_id, execution_id, parent_execution_id, workflow, event
             FROM execution_stream_events WHERE tenant_id = ? AND root_execution_id = ? AND seq > ?
             ORDER BY seq LIMIT ?`,
          )
          .all(tree.tenantId, tree.rootExecutionId, afterSequence, limit);
        return {
          events: rows.map(eventOf),
          firstAvailableSequence: stored.first_seq,
          lastSequence: stored.last_seq,
          isTerminal: stored.is_terminal === 1,
        };
      });
    });
  }

  async deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number> {
    // the streams of trees already erased first, whatever the cutoff: an older release's erasure left them
    const { markedStreamsErased } = await lazyLoad(import("./sqlite-erase-marked.js"));
    let removed = await markedStreamsErased({
      step: (batch) =>
        this.connection.serve(() =>
          this.connection.transaction(() => batch(this.connection.database)),
        ),
      scrub: this.scrubStorage,
    });
    const trees = await this.connection.serve(() =>
      this.connection.database
        .prepare(
          `SELECT tenant_id, root_execution_id, thread_id, owner_id FROM execution_stream_heads
           WHERE expires_at IS NOT NULL AND expires_at < ?`,
        )
        .all(cutoff.getTime())
        .map((row) => TreeRow.parse(row)),
    );
    for (const { tenant_id: tenantId, root_execution_id: rootExecutionId } of trees) {
      // an ended tree stays ended: asked before its rows go, never a live tree's are removed
      if (!(await isEnded({ tenantId, rootExecutionId }))) continue;
      // after the await the gate no longer covers this call: each removal is served again
      removed += await this.connection.serve(() =>
        this.connection.transaction(() => this.#removed(tenantId, rootExecutionId, cutoff)),
      );
    }
    return removed;
  }

  /** One stream's rows removed, when its expiry is still before the cutoff; the heads that went. */
  #removed(tenantId: string, rootExecutionId: string, cutoff: Date): number {
    const { database } = this.connection;
    const found = database
      .prepare(
        `SELECT 1 AS found FROM execution_stream_heads
         WHERE tenant_id = ? AND root_execution_id = ? AND expires_at IS NOT NULL AND expires_at < ?`,
      )
      .get(tenantId, rootExecutionId, cutoff.getTime());
    if (found === undefined) return 0;
    database
      .prepare("DELETE FROM execution_stream_events WHERE tenant_id = ? AND root_execution_id = ?")
      .run(tenantId, rootExecutionId);
    return Number(
      database
        .prepare("DELETE FROM execution_stream_heads WHERE tenant_id = ? AND root_execution_id = ?")
        .run(tenantId, rootExecutionId).changes,
    );
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, EXECUTION_STREAM_DATA_MAP);

  /** Whether the file still holds data of an ended tree (#1689): its data map's keys, one read. */
  readonly holdsDataOf = probingOn(() => this.connection, EXECUTION_STREAM_DATA_MAP);

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

// Stryker disable next-line CallExpression: a call made as the module loads — a mutant of it is not seen by the tests of a run that keeps the module loaded; `isSqliteImplementation(store)` in stream-store-units.test.ts pins it
sqliteImplementation(SqliteExecutionStreamRepository);
