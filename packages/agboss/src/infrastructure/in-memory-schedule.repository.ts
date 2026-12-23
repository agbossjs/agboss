import { Injectable } from "../components/decorators.js";
import { Clock, RUNTIME_CLOCK } from "./clock.js";
import type { DataMap } from "./data-map.js";
import { ErasureKind, type ErasureTarget, type StoreErasure } from "./execution-erasure.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "./in-memory-database.js";
import { inScopeOf } from "./in-memory-erase.js";
import { stepOf } from "./in-memory-step.js";
import { SCHEDULE_DATA_MAP } from "./schedule-data-map.js";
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
} from "./schedule-row.js";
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

/** The built-in default: the schedules in this instance's memory (a test's instances share them). */
@Injectable({ deps: [IN_MEMORY_DATABASE, RUNTIME_CLOCK] })
export class InMemoryScheduleRepository extends ScheduleRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = SCHEDULE_DATA_MAP;

  constructor(
    private readonly database: InMemoryDatabase,
    private readonly clock: Clock,
  ) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  #rowsOf(application: string): readonly ScheduleRow[] {
    return [...this.database.schedules.values()]
      .filter(({ record }) => record.application === application)
      .sort((a, b) => (a.record.schedule < b.record.schedule ? -1 : 1));
  }

  #save(row: ScheduleRow): void {
    this.database.schedules.set(keyOf(row.record), row);
  }

  /** The claim's row while the claim holds it. */
  #heldBy(claim: ScheduleClaim): ScheduleRow | undefined {
    const row = this.database.schedules.get(keyOf(claim));
    return row?.token === claim.token ? row : undefined;
  }

  declare(
    application: string,
    definitions: readonly ScheduleDefinition[],
    build?: ScheduleBuild,
  ): Promise<void> {
    return stepOf(() => {
      const names = new Set(definitions.map(({ schedule }) => schedule));
      for (const definition of definitions) {
        const key = keyOf({ application, schedule: definition.schedule });
        const next = declaredRow(application, this.database.schedules.get(key), definition, build);
        if (next !== undefined) this.#save(next);
      }
      for (const row of this.#rowsOf(application)) {
        const next = names.has(row.record.schedule) ? undefined : removedRow(row, build);
        if (next !== undefined) this.#save(next);
      }
    });
  }

  list(application: string): Promise<readonly ScheduleRecord[]> {
    return stepOf(() => this.#rowsOf(application).map(({ record }) => record));
  }

  claimDue(
    application: string,
    options: ScheduleClaimOptions,
  ): Promise<readonly ClaimedSchedule[]> {
    return stepOf(() =>
      this.#rowsOf(application)
        .filter((row) => isClaimable(row, options))
        .sort(byDueTime)
        .slice(0, options.limit)
        .map((row) => {
          const { record, token } = claimedRow(row, options);
          this.#save(claimedRow(row, options));
          return { record, claim: { application, schedule: record.schedule, token } };
        }),
    );
  }

  reserveFire(claim: ScheduleClaim, fire: ReservedFire): Promise<ReserveFireOutcome> {
    return stepOf((): ReserveFireOutcome => {
      const row = this.#heldBy(claim);
      if (row === undefined) return { kind: "claim-lost" };
      const fired = this.database.scheduleFires.get(fireKeyOf(claim, fire.slotAt));
      if (fired !== undefined) return { kind: "already-fired", executionId: fired.executionId };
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
    return stepOf((): CommitEvaluationOutcome => {
      const row = this.#heldBy(claim);
      if (row === undefined) return "claim-lost";
      const { fired } = evaluation;
      if (fired !== undefined) {
        const key = fireKeyOf(claim, fired.slotAt);
        const { application, schedule } = claim;
        if (!this.database.scheduleFires.has(key))
          this.database.scheduleFires.set(key, {
            application,
            schedule,
            slotAt: fired.slotAt.getTime(),
            tenantId: row.record.tenantId,
            executionId: fired.executionId,
          });
      }
      this.#save(evaluatedRow(row, evaluation));
      return "committed";
    });
  }

  setPaused(
    key: ScheduleKey,
    pause: { readonly isPaused: boolean; readonly reason?: string | undefined },
  ): Promise<PauseScheduleOutcome> {
    return stepOf((): PauseScheduleOutcome => {
      const row = this.database.schedules.get(keyOf(key));
      if (row === undefined) return "unknown";
      if (row.record.erasedAt !== undefined) return "erased";
      this.#save(pausedRow(row, pause.isPaused, pause.reason));
      return "updated";
    });
  }

  countDue(application: string, now: Date): Promise<number> {
    return stepOf(
      () => this.#rowsOf(application).filter(({ record }) => isDueAt(record, now)).length,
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

  eraseData({ scope }: ErasureTarget): Promise<StoreErasure> {
    return stepOf((): StoreErasure => {
      const isIn = inScopeOf(this.database, scope);
      const fires = this.#firesRemoved((fire) =>
        isIn({ tenantId: fire.tenantId, rootExecutionId: fire.executionId }),
      );
      const erased = { agboss_schedule_fires: fires };
      if (scope.kind !== ErasureKind.Tenant)
        return { erased, tombstoned: {}, cleared: {}, notSelected: ["agboss_schedules"] };
      const rows = [...this.database.schedules.values()].filter(
        ({ record }) => record.tenantId === scope.tenantId,
      );
      for (const row of rows) {
        const next = erasedRow(row, this.clock.now());
        if (next !== undefined) this.#save(next);
      }
      return {
        erased,
        tombstoned: {},
        cleared: { agboss_schedules: rows.length },
        notSelected: [],
      };
    });
  }
}
