import { Injectable } from "../components/decorators.js";
import { StoreClock } from "./clock.js";
import type { DataMap } from "./data-map.js";
import { ErasureKind, type ErasureTarget, type StoreErasure } from "./execution-erasure.js";
import { IN_MEMORY_DATABASE, treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { inScopeOf } from "./in-memory-erase.js";
import { stepOf } from "./in-memory-step.js";
import { inMemoryProbing, scheduleFireRows } from "./in-memory-tree-probe.js";
import { SCHEDULE_DATA_MAP } from "./schedule-data-map.js";
import {
  claimSchedulesStep,
  commitScheduleStep,
  declareSchedulesStep,
  erasedScheduleRow,
  giveUpScheduleStep,
  holdScheduleStep,
  isScheduleWaiting,
  nameActiveScheduleStep,
  pauseScheduleStep,
  reserveScheduleStep,
  resumeScheduleStep,
  type ScheduleTables,
} from "./schedule-store-steps.js";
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
} from "./schedule.repository.js";

/** One slot that fired, in memory. */
export interface InMemoryScheduleFire extends ScheduleKey {
  readonly slotAt: number;
  readonly tenantId: string;
  readonly executionId: string;
}

const keyOf = ({ application, schedule }: ScheduleKey): string =>
  JSON.stringify([application, schedule]);

const fireKeyOf = ({ application, schedule }: ScheduleKey, slotAt: Date): string =>
  JSON.stringify([application, schedule, slotAt.getTime()]);

/** The rows of the memory, as the steps read and write them. */
const tablesOf = (database: InMemoryDatabase): ScheduleTables => ({
  rowsOf: (application) =>
    [...database.schedules.values()]
      .filter(({ record }) => record.application === application)
      .sort((a, b) => (a.record.schedule < b.record.schedule ? -1 : 1)),
  rowAt: (key) => database.schedules.get(keyOf(key)),
  save: (row) => {
    database.schedules.set(keyOf(row.record), row);
  },
  firedAt: (key, slotAt) => database.scheduleFires.get(fireKeyOf(key, slotAt)),
  saveFire: ({ application, schedule }, tenantId, { slotAt, executionId }) => {
    const key = fireKeyOf({ application, schedule }, slotAt);
    const fire = { application, schedule, slotAt: slotAt.getTime(), tenantId, executionId };
    if (!database.scheduleFires.has(key)) database.scheduleFires.set(key, fire);
  },
  isErasedTenant: (tenantId) => database.scheduleErasedTenants.has(tenantId),
  isErasedTree: (tenantId, executionId) =>
    database.treeFences.get(treeKeyOf(tenantId, executionId))?.erasedAt !== undefined,
});

/** The built-in default: the schedules in this instance's memory (a test's instances share them). */
@Injectable({ deps: [IN_MEMORY_DATABASE, StoreClock] })
export class InMemoryScheduleRepository extends ScheduleRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = SCHEDULE_DATA_MAP;

  readonly #tables: ScheduleTables;

  constructor(
    private readonly database: InMemoryDatabase,
    private readonly clock: Pick<StoreClock, "now">,
  ) {
    super();
    this.#tables = tablesOf(database);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  declare(
    application: string,
    definitions: readonly ScheduleDefinition[],
    build?: ScheduleBuild,
    // Stryker disable next-line ArrayDeclaration: gone.buildId is undefined on a string and never matches from.buildId in isSameBuild
    { rolledBack = [] }: ScheduleDeclareOptions = {},
  ): Promise<ScheduleDeclareOutcome> {
    return stepOf(() => {
      const declarer = { application, build, rolledBack, now: this.clock.now() };
      return declareSchedulesStep(this.#tables, declarer, definitions);
    });
  }

  list(application: string): Promise<readonly ScheduleRecord[]> {
    return stepOf(() => this.#tables.rowsOf(application).map(({ record }) => record));
  }

  claimDue(
    application: string,
    options: ScheduleClaimOptions,
  ): Promise<readonly ClaimedSchedule[]> {
    return stepOf(() => claimSchedulesStep(this.#tables, application, options, this.clock.now()));
  }

  reserveFire(claim: ScheduleClaim, fire: FireToReserve): Promise<ReserveFireOutcome> {
    return stepOf(() => reserveScheduleStep(this.#tables, claim, fire));
  }

  commitEvaluation(
    claim: ScheduleClaim,
    evaluation: ScheduleEvaluation,
  ): Promise<CommitEvaluationOutcome> {
    return stepOf(() => commitScheduleStep(this.#tables, claim, evaluation));
  }

  giveUpReservation(claim: ScheduleClaim): Promise<GiveUpReservationOutcome> {
    return stepOf(() => giveUpScheduleStep(this.#tables, claim));
  }

  holdReservation(claim: ScheduleClaim): Promise<HoldReservationOutcome> {
    return stepOf(() => holdScheduleStep(this.#tables, claim));
  }

  pause(
    ...[key, reason, expectedTenantId]: Parameters<ScheduleRepository["pause"]>
  ): Promise<PauseScheduleOutcome> {
    return stepOf(() => pauseScheduleStep(this.#tables, key, reason, expectedTenantId));
  }

  nameActive(key: ScheduleKey, run: RunToName): Promise<boolean> {
    return stepOf(() => nameActiveScheduleStep(this.#tables, key, run));
  }

  resume(
    ...[key, { catchesUp, expectedTenantId }]: Parameters<ScheduleRepository["resume"]>
  ): Promise<ResumeScheduleOutcome> {
    return stepOf(() =>
      resumeScheduleStep(this.#tables, key, catchesUp, this.clock.now(), expectedTenantId),
    );
  }

  readmitTenant(tenantId: string): Promise<boolean> {
    return stepOf(() => this.database.scheduleErasedTenants.delete(tenantId));
  }

  countDue(application: string): Promise<number> {
    return stepOf(() => {
      const now = this.clock.now();
      return this.#tables.rowsOf(application).filter(({ record }) => isScheduleWaiting(record, now))
        .length;
    });
  }

  findReservedRoots(): Promise<readonly ReservedRoot[]> {
    return stepOf(() =>
      [...this.database.schedules.values()].flatMap(({ record: { reserved } }) =>
        reserved === undefined
          ? []
          : [{ tenantId: reserved.tenantId, executionId: reserved.executionId }],
      ),
    );
  }

  deleteFiresBefore(application: string, cutoff: Date): Promise<number> {
    return stepOf(() =>
      this.#firesRemoved(
        (fire) => fire.application === application && fire.slotAt < cutoff.getTime(),
      ),
    );
  }

  #firesRemoved(isGone: (fire: InMemoryScheduleFire) => boolean): number {
    const gone = [...this.database.scheduleFires].filter(([, fire]) => isGone(fire));
    for (const [key] of gone) this.database.scheduleFires.delete(key);
    return gone.length;
  }

  /** Whether a slot that fired still names the tree (#1689): its fence row stays while one does. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, scheduleFireRows);

  eraseData({ scope }: ErasureTarget): Promise<StoreErasure> {
    return stepOf((): StoreErasure => {
      const isIn = inScopeOf(this.database, scope);
      const fires = this.#firesRemoved((fire) =>
        isIn({ tenantId: fire.tenantId, rootExecutionId: fire.executionId }),
      );
      const erased = { agboss_schedule_fires: fires };
      if (scope.kind !== ErasureKind.Tenant)
        return { erased, tombstoned: {}, cleared: {}, notSelected: ["agboss_schedules"] };
      if (!this.database.scheduleErasedTenants.has(scope.tenantId))
        this.database.scheduleErasedTenants.set(scope.tenantId, this.clock.now());
      const rows = [...this.database.schedules.values()];
      for (const row of rows) {
        const next = erasedScheduleRow(row, scope.tenantId, this.clock.now());
        if (next !== undefined) this.#tables.save(next);
      }
      const own = rows.filter(({ record }) => record.tenantId === scope.tenantId);
      return {
        erased,
        tombstoned: {},
        cleared: { agboss_schedules: own.length },
        notSelected: [],
      };
    });
  }
}
