import type { ErasureTarget, StoreErasure } from "./execution-erasure.js";
import type {
  ClaimedSchedule,
  CommitEvaluationOutcome,
  PauseScheduleOutcome,
  ReservedFire,
  ReserveFireOutcome,
  ResumeScheduleOutcome,
  ScheduleBuild,
  ScheduleClaim,
  ScheduleClaimOptions,
  ScheduleDeclareOptions,
  ScheduleDeclareOutcome,
  ScheduleDefinition,
  ScheduleEvaluation,
  ScheduleKey,
  ScheduleRecord,
  ScheduleResumption,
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
   * one never writes over one with it), unless its build is one of `rolledBack`: then the row is taken over and says so.
   * `nextFireAt` is taken anew when the cadence or the zone changed or the row was disabled, and else only when it is earlier
   * than the row's and past the last slot looked at (a calendar that opens earlier now); the pause, the active execution, the
   * buffered slot and a reservation stay. A schedule no longer declared is disabled. A schedule of an erased
   * tenant is refused: neither made, nor revived, nor moved there. A changed row ends its claim.
   */
  abstract declare(
    application: string,
    definitions: readonly ScheduleDefinition[],
    build?: ScheduleBuild,
    options?: ScheduleDeclareOptions,
  ): Promise<ScheduleDeclareOutcome>;

  /** The application's schedules, by name. */
  abstract list(application: string): Promise<readonly ScheduleRecord[]>;

  /**
   * Claims the schedules that are due at `now` — enabled, not paused, not erased, with `nextFireAt` reached, a buffered slot
   * or an unfinished reservation — declared by exactly the claimer's build and under no running claim. Of two claimers one
   * gets a schedule, until its `until`.
   */
  abstract claimDue(
    application: string,
    options: ScheduleClaimOptions,
  ): Promise<readonly ClaimedSchedule[]>;

  /** Writes the slot about to fire, before its execution is enqueued; refused as `ReserveFireOutcome` says. */
  abstract reserveFire(claim: ScheduleClaim, fire: ReservedFire): Promise<ReserveFireOutcome>;

  /**
   * Writes what the claimer decided, adds the fire to the ledger (a slot already there stays as it is) and releases the claim.
   * A reserved fire is never dropped in silence: the evaluation fires its slot or names it as `givenUp`.
   */
  abstract commitEvaluation(
    claim: ScheduleClaim,
    evaluation: ScheduleEvaluation,
  ): Promise<CommitEvaluationOutcome>;

  /** Pauses a schedule, or gives a paused one new words; an erased one is refused. */
  abstract pause(key: ScheduleKey, reason?: string): Promise<PauseScheduleOutcome>;

  /**
   * Lifts a pause at `at` and ends the claim: the row's `resumed` tells the next evaluation what to do with the slots that
   * came due by then. An erased schedule is refused.
   */
  abstract resume(key: ScheduleKey, resumption: ScheduleResumption): Promise<ResumeScheduleOutcome>;

  /** How many of the application's schedules have something to do at `now`, claimed or not. */
  abstract countDue(application: string, now: Date): Promise<number>;

  /** Removes the application's fires of slots before `cutoff`; how many went. */
  abstract deleteFiresBefore(application: string, cutoff: Date): Promise<number>;

  /**
   * Erases by the data map (#1471, ADR-0037). A tenant's erasure also ends its schedules: paused, `erasedAt` set, nothing
   * reserved or buffered, every claim over. The tenant stays marked, with or without a schedule: no declaration gives it one.
   */
  abstract eraseData(target: ErasureTarget): Promise<StoreErasure>;

  /** Takes the mark off a tenant that begins anew: the next declaration may give it schedules. `false`: it was not marked. */
  abstract readmitTenant(tenantId: string): Promise<boolean>;
}
