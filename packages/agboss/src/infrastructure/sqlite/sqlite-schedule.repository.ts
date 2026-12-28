import { Injectable } from "../../components/decorators.js";
import { StoreClock } from "../clock.js";
import type { DataMap } from "../data-map.js";
import { ErasureKind, type ErasureTarget, type StoreErasure } from "../execution-erasure.js";
import { stepOf } from "../in-memory-step.js";
import { SCHEDULE_DATA_MAP } from "../schedule-data-map.js";
import {
  claimSchedulesStep,
  commitScheduleStep,
  declareSchedulesStep,
  erasedScheduleRow,
  giveUpScheduleStep,
  holdScheduleStep,
  isScheduleClaimable,
  isScheduleWaiting,
  nameActiveScheduleStep,
  pauseScheduleStep,
  reserveScheduleStep,
  resumeScheduleStep,
  type ScheduleTables,
} from "../schedule-store-steps.js";
import {
  ScheduleRepository,
  type ClaimedSchedule,
  type CommitEvaluationOutcome,
  type GiveUpReservationOutcome,
  type HoldReservationOutcome,
  type PauseScheduleOutcome,
  type FireToReserve,
  type ReservedRoot,
  type ReserveFireOutcome,
  type ResumeScheduleOutcome,
  type RunToName,
  type ScheduleBuild,
  type ScheduleClaim,
  type ScheduleClaimOptions,
  type ScheduleDeclareOptions,
  type ScheduleDeclareOutcome,
  type ScheduleDefinition,
  type ScheduleEvaluation,
  type ScheduleKey,
  type ScheduleRecord,
  type ScheduleResumption,
} from "../schedule.repository.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { erasedByMap, probingOn } from "./sqlite-erase-by-map.js";
import { scheduleRowOf } from "./sqlite-schedule-rows.js";
import { savedErasedTenant, savedSchedule, scheduleTablesOn } from "./sqlite-schedule-tables.js";
import { scrubbingOn } from "./sqlite-scrub.js";

/**
 * `ScheduleRepository` on the application's SQLite file (#1615). Every write reads the row and writes what a transition of
 * `schedule-row.ts` makes of it in one `BEGIN IMMEDIATE` transaction, so of two processes on one file one claims a schedule
 * and a claim that was taken over writes nothing. Times are the host's milliseconds. An application has a
 * handful of schedules: a look reads them all.
 */
@Injectable({ deps: [SqliteConnection, StoreClock] })
export class SqliteScheduleRepository extends ScheduleRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = SCHEDULE_DATA_MAP;

  constructor(
    private readonly connection: SqliteConnection,
    private readonly clock: Pick<StoreClock, "now">,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  #tables(): ScheduleTables {
    return scheduleTablesOn(this.connection.database);
  }

  /** One transaction as a promise. */
  #step<T>(work: (tables: ScheduleTables) => T): Promise<T> {
    return stepOf(() => this.connection.transaction(() => work(this.#tables())));
  }

  declare(
    application: string,
    definitions: readonly ScheduleDefinition[],
    build?: ScheduleBuild,
    // Stryker disable next-line ArrayDeclaration: gone.buildId is undefined on a string and never matches from.buildId in isSameBuild
    { rolledBack = [] }: ScheduleDeclareOptions = {},
  ): Promise<ScheduleDeclareOutcome> {
    return this.#step((tables) => {
      const declarer = { application, build, rolledBack, now: this.clock.now() };
      return declareSchedulesStep(tables, declarer, definitions);
    });
  }

  list(application: string): Promise<readonly ScheduleRecord[]> {
    return stepOf(() =>
      this.#tables()
        .rowsOf(application)
        .map(({ record }) => record),
    );
  }

  claimDue(
    application: string,
    options: ScheduleClaimOptions,
  ): Promise<readonly ClaimedSchedule[]> {
    return stepOf(() => {
      const rows = this.#tables().rowsOf(application);
      // most looks find nothing: they never take the file's write lock
      if (!rows.some((row) => isScheduleClaimable(row, options, this.clock.now()))) return [];
      return this.connection.transaction(() =>
        claimSchedulesStep(this.#tables(), application, options, this.clock.now()),
      );
    });
  }

  reserveFire(claim: ScheduleClaim, fire: FireToReserve): Promise<ReserveFireOutcome> {
    return this.#step((tables) => reserveScheduleStep(tables, claim, fire));
  }

  commitEvaluation(
    claim: ScheduleClaim,
    evaluation: ScheduleEvaluation,
  ): Promise<CommitEvaluationOutcome> {
    return this.#step((tables) => commitScheduleStep(tables, claim, evaluation));
  }

  giveUpReservation(claim: ScheduleClaim): Promise<GiveUpReservationOutcome> {
    return this.#step((tables) => giveUpScheduleStep(tables, claim));
  }

  holdReservation(claim: ScheduleClaim): Promise<HoldReservationOutcome> {
    return this.#step((tables) => holdScheduleStep(tables, claim));
  }

  pause(
    key: ScheduleKey,
    reason?: string,
    expectedTenantId?: string,
  ): Promise<PauseScheduleOutcome> {
    return this.#step((tables) => pauseScheduleStep(tables, key, reason, expectedTenantId));
  }

  nameActive(key: ScheduleKey, run: RunToName): Promise<boolean> {
    return this.#step((tables) => nameActiveScheduleStep(tables, key, run));
  }

  resume(
    key: ScheduleKey,
    {
      catchesUp,
      expectedTenantId,
    }: Pick<ScheduleResumption, "catchesUp"> & {
      readonly expectedTenantId?: string | undefined;
    },
  ): Promise<ResumeScheduleOutcome> {
    return this.#step((tables) =>
      resumeScheduleStep(tables, key, catchesUp, this.clock.now(), expectedTenantId),
    );
  }

  readmitTenant(tenantId: string): Promise<boolean> {
    return stepOf(() => {
      const { changes } = this.connection.database
        .prepare("DELETE FROM agboss_schedule_erased_tenants WHERE tenant_id = ?")
        .run(tenantId);
      return Number(changes) > 0;
    });
  }

  async countDue(application: string): Promise<number> {
    const rows = await this.list(application);
    return rows.filter((record) => isScheduleWaiting(record, this.clock.now())).length;
  }

  findReservedRoots(): Promise<readonly ReservedRoot[]> {
    return stepOf(() =>
      this.connection.database
        .prepare(
          `SELECT reserved_tenant_id, reserved_execution_id FROM agboss_schedules
           WHERE reserved_execution_id IS NOT NULL`,
        )
        .all()
        .map((row) => ({
          tenantId: String(row.reserved_tenant_id),
          executionId: String(row.reserved_execution_id),
        })),
    );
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

  /** Whether a slot that fired still names the tree (#1689): its fence row stays while one does. */
  readonly holdsDataOf = probingOn(() => this.connection, SCHEDULE_DATA_MAP);

  /** The data map's erasure and, for a tenant, the end of its schedules: one transaction (#1471, ADR-0037). */
  eraseData({ scope }: ErasureTarget): Promise<StoreErasure> {
    const { connection } = this;
    return connection.serve(() =>
      connection.transaction(() => {
        const { database } = connection;
        const done = erasedByMap(database, SCHEDULE_DATA_MAP, scope);
        if (scope.kind !== ErasureKind.Tenant) return done;
        savedErasedTenant(database, scope.tenantId, this.clock.now());
        const rows = database
          .prepare("SELECT * FROM agboss_schedules WHERE tenant_id = ? OR reserved_tenant_id = ?")
          .all(scope.tenantId, scope.tenantId);
        for (const row of rows) {
          const next = erasedScheduleRow(scheduleRowOf(row), scope.tenantId, this.clock.now());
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
