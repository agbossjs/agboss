import type { ErasureTarget, StoreErasure } from "./execution-erasure.js";
import type {
  ClaimedSchedule,
  CommitEvaluationOutcome,
  PauseScheduleOutcome,
  ReservedFire,
  ReserveFireOutcome,
  ScheduleBuild,
  ScheduleClaim,
  ScheduleClaimOptions,
  ScheduleDefinition,
  ScheduleEvaluation,
  ScheduleKey,
  ScheduleRecord,
} from "./schedule-store-types.js";

export type * from "./schedule-store-types.js";

/**
 * Infrastructure (#1615): the schedules of the applications — a row each, claimed by the one instance that evaluates it —
 * and the ledger of the slots that fired. A slot fires at most once by two fences: the root queue refuses a second root of
 * one `scheduleSlotKey` while it keeps the first, and this ledger names the slot for as long as its retention. The order of
 * a fire is `claimDue`, `reserveFire`, the enqueue, `commitEvaluation`: an instance that dies in between leaves the
 * reservation, and the next claimer finishes that same slot with that same execution id. Every method is one atomic step.
 */
export abstract class ScheduleRepository {
  /** Resolves when the store is reachable (one fast round trip), rejects with why not (#300). */
  abstract ping(): Promise<void>;

  /**
   * Makes the application's rows what `build` declares. A row a higher `buildSequence` wrote stays as it is (a build without
   * one never writes over one with it). `nextFireAt` is taken anew only when the cadence or the zone changed or the row was
   * disabled; the pause, the active execution, the buffered slot and a reservation stay. A schedule no longer declared is
   * disabled. An erased row stays erased, unless the schedule now names another tenant. A changed row ends its claim.
   */
  abstract declare(
    application: string,
    definitions: readonly ScheduleDefinition[],
    build?: ScheduleBuild,
  ): Promise<void>;

  /** The application's schedules, by name. */
  abstract list(application: string): Promise<readonly ScheduleRecord[]>;

  /**
   * Claims the schedules that are due at `now` — enabled, not paused, not erased, with `nextFireAt` reached, a buffered slot
   * or an unfinished reservation — declared by exactly the claimer's build and under no running claim. Of two claimers one
   * gets a schedule, until `until`.
   */
  abstract claimDue(
    application: string,
    options: ScheduleClaimOptions,
  ): Promise<readonly ClaimedSchedule[]>;

  /** Writes the slot about to fire, before its execution is enqueued; refused as `ReserveFireOutcome` says. */
  abstract reserveFire(claim: ScheduleClaim, fire: ReservedFire): Promise<ReserveFireOutcome>;

  /** Writes what the claimer decided, adds the fire to the ledger (a slot already there stays as it is) and releases the claim. */
  abstract commitEvaluation(
    claim: ScheduleClaim,
    evaluation: ScheduleEvaluation,
  ): Promise<CommitEvaluationOutcome>;

  /** Pauses or resumes a schedule; an erased one is refused. */
  abstract setPaused(
    key: ScheduleKey,
    pause: { readonly isPaused: boolean; readonly reason?: string | undefined },
  ): Promise<PauseScheduleOutcome>;

  /** How many of the application's schedules have something to do at `now`, claimed or not. */
  abstract countDue(application: string, now: Date): Promise<number>;

  /** Removes the application's fires of slots before `cutoff`; how many went. */
  abstract deleteFiresBefore(application: string, cutoff: Date): Promise<number>;

  /**
   * Erases by the data map (#1471, ADR-0037). A tenant's erasure also ends its schedules: paused, `erasedAt` set, nothing
   * reserved or buffered, every claim over.
   */
  abstract eraseData(target: ErasureTarget): Promise<StoreErasure>;
}
