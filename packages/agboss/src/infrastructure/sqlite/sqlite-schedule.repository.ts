import { Injectable } from "../../components/decorators.js";
import { Clock, RUNTIME_CLOCK } from "../clock.js";
import type { DataMap } from "../data-map.js";
import { ErasureKind, type ErasureTarget, type StoreErasure } from "../execution-erasure.js";
import { stepOf } from "../in-memory-step.js";
import { SCHEDULE_DATA_MAP } from "../schedule-data-map.js";
import {
  byDueTime,
  claimedRow,
  declaredRow,
  erasedRow,
  evaluatedRow,
  isClaimable,
  isDueAt,
  pausedRow,
  removedRow,
  reservedRow,
  type ScheduleRow,
} from "../schedule-row.js";
import {
  ScheduleRepository,
  type ClaimedSchedule,
  type CommitEvaluationOutcome,
  type PauseScheduleOutcome,
  type ReservedFire,
  type ReserveFireOutcome,
  type ScheduleBuild,
  type ScheduleClaim,
  type ScheduleClaimOptions,
  type ScheduleDefinition,
  type ScheduleEvaluation,
  type ScheduleKey,
  type ScheduleRecord,
} from "../schedule.repository.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { erasedByMap } from "./sqlite-erase-by-map.js";
import {
  savedSchedule,
  scheduleRowAt,
  scheduleRowOf,
  scheduleRowsOf,
} from "./sqlite-schedule-rows.js";
import { scrubbingOn } from "./sqlite-scrub.js";

/**
 * `ScheduleRepository` on the application's SQLite file (#1615). Every write reads the row and writes what a transition of
 * `schedule-row.ts` makes of it in one `BEGIN IMMEDIATE` transaction, so of two processes on one file one claims a schedule
 * and a claim that was taken over writes nothing. Times are the framework clock's milliseconds. An application has a
 * handful of schedules: a look reads them all.
 */
@Injectable({ deps: [SqliteConnection, RUNTIME_CLOCK] })
export class SqliteScheduleRepository extends ScheduleRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = SCHEDULE_DATA_MAP;

  constructor(
    private readonly connection: SqliteConnection,
    private readonly clock: Clock,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  /** One transaction as a promise. */
  #step<T>(work: () => T): Promise<T> {
    return stepOf(() => this.connection.transaction(work));
  }

  #save(row: ScheduleRow): void {
    savedSchedule(this.connection.database, row);
  }

  /** The claim's row while the claim holds it. */
  #heldBy(claim: ScheduleClaim): ScheduleRow | undefined {
    const row = scheduleRowAt(this.connection.database, claim);
    return row?.token === claim.token ? row : undefined;
  }

  declare(
    application: string,
    definitions: readonly ScheduleDefinition[],
    build?: ScheduleBuild,
  ): Promise<void> {
    return this.#step(() => {
      const stored = new Map(
        scheduleRowsOf(this.connection.database, application).map((row) => [
          row.record.schedule,
          row,
        ]),
      );
      for (const definition of definitions) {
        const next = declaredRow(application, stored.get(definition.schedule), definition, build);
        stored.delete(definition.schedule);
        if (next !== undefined) this.#save(next);
      }
      for (const row of stored.values()) {
        const next = removedRow(row, build);
        if (next !== undefined) this.#save(next);
      }
    });
  }

  list(application: string): Promise<readonly ScheduleRecord[]> {
    return stepOf(() =>
      scheduleRowsOf(this.connection.database, application).map(({ record }) => record),
    );
  }

  claimDue(
    application: string,
    options: ScheduleClaimOptions,
  ): Promise<readonly ClaimedSchedule[]> {
    return stepOf(() => {
      const claimable = () =>
        scheduleRowsOf(this.connection.database, application).filter((row) =>
          isClaimable(row, options),
        );
      // most looks find nothing: they never take the file's write lock
      if (claimable().length === 0) return [];
      return this.connection.transaction(() =>
        [...claimable()]
          .sort(byDueTime)
          .slice(0, options.limit)
          .map((row) => {
            const claimed = claimedRow(row, options);
            this.#save(claimed);
            const { schedule } = row.record;
            return {
              record: row.record,
              claim: { application, schedule, token: claimed.token },
            };
          }),
      );
    });
  }

  reserveFire(claim: ScheduleClaim, fire: ReservedFire): Promise<ReserveFireOutcome> {
    return this.#step((): ReserveFireOutcome => {
      const row = this.#heldBy(claim);
      if (row === undefined) return { kind: "claim-lost" };
      const fired = this.connection.database
        .prepare(
          "SELECT execution_id FROM agboss_schedule_fires WHERE application_name = ? AND schedule_name = ? AND slot_at = ?",
        )
        .get(claim.application, claim.schedule, fire.slotAt.getTime());
      if (fired !== undefined)
        return { kind: "already-fired", executionId: String(fired.execution_id) };
      const next = reservedRow(row, fire);
      if (next === undefined) return { kind: "stopped" };
      this.#save(next);
      return { kind: "reserved" };
    });
  }

  commitEvaluation(
    claim: ScheduleClaim,
    evaluation: ScheduleEvaluation,
  ): Promise<CommitEvaluationOutcome> {
    return this.#step((): CommitEvaluationOutcome => {
      const row = this.#heldBy(claim);
      if (row === undefined) return "claim-lost";
      const { fired } = evaluation;
      if (fired !== undefined)
        this.connection.database
          .prepare(
            `INSERT INTO agboss_schedule_fires (application_name, schedule_name, slot_at, tenant_id, execution_id, fired_at)
             VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (application_name, schedule_name, slot_at) DO NOTHING`,
          )
          .run(
            claim.application,
            claim.schedule,
            fired.slotAt.getTime(),
            row.record.tenantId,
            fired.executionId,
            fired.firedAt.getTime(),
          );
      this.#save(evaluatedRow(row, evaluation));
      return "committed";
    });
  }

  setPaused(
    key: ScheduleKey,
    pause: { readonly isPaused: boolean; readonly reason?: string | undefined },
  ): Promise<PauseScheduleOutcome> {
    return this.#step((): PauseScheduleOutcome => {
      const row = scheduleRowAt(this.connection.database, key);
      if (row === undefined) return "unknown";
      if (row.record.erasedAt !== undefined) return "erased";
      this.#save(pausedRow(row, pause.isPaused, pause.reason));
      return "updated";
    });
  }

  async countDue(application: string, now: Date): Promise<number> {
    return (await this.list(application)).filter((record) => isDueAt(record, now)).length;
  }

  deleteFiresBefore(application: string, cutoff: Date): Promise<number> {
    return stepOf(() =>
      Number(
        this.connection.database
          .prepare("DELETE FROM agboss_schedule_fires WHERE application_name = ? AND slot_at < ?")
          .run(application, cutoff.getTime()).changes,
      ),
    );
  }

  /** The data map's erasure and, for a tenant, the end of its schedules: one transaction (#1471, ADR-0037). */
  eraseData({ scope }: ErasureTarget): Promise<StoreErasure> {
    const { connection } = this;
    return connection.serve(() =>
      connection.transaction(() => {
        const { database } = connection;
        const done = erasedByMap(database, SCHEDULE_DATA_MAP, scope);
        if (scope.kind !== ErasureKind.Tenant) return done;
        const rows = database
          .prepare("SELECT * FROM agboss_schedules WHERE tenant_id = ?")
          .all(scope.tenantId);
        for (const row of rows) {
          const next = erasedRow(scheduleRowOf(row), this.clock.now());
          if (next !== undefined) savedSchedule(database, next);
        }
        return done;
      }),
    );
  }

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

// Stryker disable next-line CallExpression: a call made as the module loads — a mutant of it is not seen by the tests of a run that keeps the module loaded; `isSqliteImplementation(store)` in sqlite-schedule.test.ts pins it
sqliteImplementation(SqliteScheduleRepository);
