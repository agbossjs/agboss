import type { DataMap } from "../data-map.js";
import { Injectable } from "../../components/decorators.js";
import { EXPERIMENT_DATA_MAP } from "../experiment-data-map.js";
import { ExperimentRepository } from "../experiment.repository.js";
import { checkedCount } from "../execution-stream.repository.js";
import { stepOf } from "../in-memory-step.js";
import { erasingOn } from "./sqlite-erase-by-map.js";
import { pinOf, recordOf } from "./sqlite-experiment-rows.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { scrubbingOn } from "./sqlite-scrub.js";
import type {
  ExperimentQuery,
  ExperimentRecord,
  ExperimentReplaceOutcome,
  StickyPin,
  StickyPinKey,
} from "../../experiments/record.js";

const SELECT = "SELECT doc FROM agboss_experiments";
const KEY = "tenant_id = ? AND experiment_id = ? AND subject_kind = ? AND subject_key = ?";
const keyValues = (key: StickyPinKey): readonly string[] => [
  key.tenantId,
  key.experimentId,
  key.kind,
  key.subjectKey,
];

/**
 * `ExperimentRepository` on the application's SQLite file (#1665): an experiment is one row — its document as JSON beside the
 * columns it is listed by — and a pin one row on its four-part key. Every write is one `BEGIN IMMEDIATE` transaction, so the
 * version check of `replace` and the first-writer-wins of `pin` hold between two connections to the file.
 */
@Injectable({ deps: [SqliteConnection] })
export class SqliteExperimentRepository extends ExperimentRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXPERIMENT_DATA_MAP;

  constructor(private readonly connection: SqliteConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  create(record: ExperimentRecord): Promise<boolean> {
    return stepOf(() =>
      this.connection.transaction(
        () =>
          Number(
            this.connection.database
              .prepare(
                `INSERT OR IGNORE INTO agboss_experiments
                   (experiment_id, workflow, tenant_scope, status, version, expires_at, doc)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(...columnsOf(record)).changes,
          ) === 1,
      ),
    );
  }

  find(experimentId: string): Promise<ExperimentRecord | undefined> {
    return stepOf(() => {
      const row = this.connection.database
        .prepare(`${SELECT} WHERE experiment_id = ?`)
        .get(experimentId);
      return row === undefined ? undefined : recordOf(row);
    });
  }

  list(query: ExperimentQuery): Promise<readonly ExperimentRecord[]> {
    return stepOf(() => {
      const limit = checkedCount("limit", query.limit, 1);
      const where = [
        ...(query.workflow === undefined ? [] : [["workflow = ?", query.workflow] as const]),
        ...(query.status === undefined ? [] : [["status = ?", query.status] as const]),
        ...(query.tenantId === undefined
          ? []
          : [["(tenant_scope = ? OR tenant_scope = '*')", query.tenantId] as const]),
      ];
      const condition =
        where.length === 0 ? "" : ` WHERE ${where.map(([sql]) => sql).join(" AND ")}`;
      // `created` is inside the document: the order is the text of its ISO time, which sorts as the instant does
      return this.connection.database
        .prepare(
          `${SELECT}${condition} ORDER BY json_extract(doc, '$.createdAt'), experiment_id LIMIT ?`,
        )
        .all(...where.map(([, value]) => value), limit)
        .map(recordOf);
    });
  }

  replace(next: ExperimentRecord, expectedVersion: number): Promise<ExperimentReplaceOutcome> {
    return stepOf(() =>
      this.connection.transaction((): ExperimentReplaceOutcome => {
        const record = { ...next, version: expectedVersion + 1 };
        const changed = this.connection.database
          .prepare(
            `UPDATE agboss_experiments SET workflow = ?, tenant_scope = ?, status = ?, version = ?, expires_at = ?, doc = ?
             WHERE experiment_id = ? AND version = ?`,
          )
          .run(...columnsOf(record).slice(1), record.experimentId, expectedVersion);
        if (Number(changed.changes) === 1) return { replaced: true, record };
        const row = this.connection.database
          .prepare(`${SELECT} WHERE experiment_id = ?`)
          .get(next.experimentId);
        return { replaced: false, current: row === undefined ? undefined : recordOf(row) };
      }),
    );
  }

  pin(pin: StickyPin): Promise<StickyPin> {
    return stepOf(() =>
      this.connection.transaction(() => {
        const { database } = this.connection;
        database
          .prepare(
            `INSERT OR IGNORE INTO agboss_experiment_sticky_pins
               (tenant_id, experiment_id, subject_kind, subject_key, variant_id, thread_id, owner_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            ...keyValues(pin),
            pin.variantId,
            pin.threadId ?? null,
            pin.ownerId ?? null,
            pin.createdAt.toISOString(),
          );
        return pinOf(
          database
            .prepare(`SELECT * FROM agboss_experiment_sticky_pins WHERE ${KEY}`)
            .get(...keyValues(pin)),
        );
      }),
    );
  }

  findPin(key: StickyPinKey): Promise<StickyPin | undefined> {
    return stepOf(() => {
      const row = this.connection.database
        .prepare(`SELECT * FROM agboss_experiment_sticky_pins WHERE ${KEY}`)
        .get(...keyValues(key));
      return row === undefined ? undefined : pinOf(row);
    });
  }

  deleteExpiredBefore(cutoff: Date): Promise<number> {
    return stepOf(() =>
      this.connection.transaction(() => {
        const { database } = this.connection;
        const expired = "SELECT experiment_id FROM agboss_experiments WHERE expires_at < ?";
        database
          .prepare(`DELETE FROM agboss_experiment_sticky_pins WHERE experiment_id IN (${expired})`)
          .run(cutoff.getTime());
        return Number(
          database
            .prepare("DELETE FROM agboss_experiments WHERE expires_at < ?")
            .run(cutoff.getTime()).changes,
        );
      }),
    );
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, EXPERIMENT_DATA_MAP);

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

/** The columns of an experiment's row, in the order the statements bind them: its id first. */
function columnsOf(record: ExperimentRecord): readonly (string | number | null)[] {
  return [
    record.experimentId,
    record.workflow,
    record.tenantScope,
    record.status,
    record.version,
    record.expiresAt?.getTime() ?? null,
    JSON.stringify(record),
  ];
}

// Stryker disable next-line CallExpression: a call made as the module loads — a mutant of it is not seen by the tests of a run that keeps the module loaded; `isSqliteImplementation(store)` in the experiment store units pins it
sqliteImplementation(SqliteExperimentRepository);
