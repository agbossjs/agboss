import type { ErasureTarget, StoreErasure } from "./execution-erasure.js";
import type {
  ClaimedSchedule,
  CommitEvaluationOutcome,
  GiveUpReservationOutcome,
  HoldReservationOutcome,
  PauseScheduleOutcome,
  FireToReserve,
  ReservedRoot,
  ReserveFireOutcome,
  ResumeScheduleOutcome,
  RunToName,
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
 * reservation, and the next claimer finishes that same slot with that same execution id.
 *
 * Every method is one atomic step on the store's own time (`StoreClock`): of two instances whose clocks differ neither sees a
 * claim end early. Every row has a token, and whatever writes the row moves it, but for `reserveFire` and `giveUpReservation`:
 * the holder of a claim writes only while its token is the row's, so a pause that comes between its read and its write wins.
 * The token is no revision of the row: a store that compares instead of locking has one of its own, which every write moves
 * (`schedule-store-steps.ts`). An instant that is an invalid `Date` is refused, nothing written.
 */
export abstract class ScheduleRepository {
  /** Resolves when the store is reachable (one fast round trip), rejects with why not (#300). */
  abstract ping(): Promise<void>;

  /**
   * Makes the application's rows what `build` declares. A row a higher `buildSequence` wrote stays as it is (a build without
   * one never writes over one with it), unless its build is one of `rolledBack`: then the row is taken over and says so.
   *
   * Where the row goes on (`nextFireAt`, `nextSlotAt`, `search`) is taken from the declaration when the cadence, the zone or
   * the calendar changed or the row was disabled. Else the row's own stays, unless the declaration found an earlier slot past
   * `lastSlotAt` (a calendar that opens earlier now). A slot that had come and nobody looked at is kept as `passedSlotAt`,
   * with the former cadence of those that came after it (`passedRest`). A
   * schedule that is disabled, moves to another tenant, or is no longer declared — which disables it — has no slot left:
   * those that had come, and the buffered one, are answered as `dropped`. The pause, `lastSlotAt` and an open reservation
   * stay through all of it, and an open reservation another build left becomes this one's to settle, on a disabled row
   * too; the active execution and the buffered slot do not follow to another tenant, and only `BufferOne`
   * keeps the latter.
   *
   * A schedule of an erased tenant is refused: neither made, nor revived, nor moved there. A row the declaration does not
   * change is not written, and its claim goes on.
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
   * Claims the schedules that have something to do now, declared by exactly the claimer's build and under no running claim:
   * those with a reservation that is not held, whatever became of them since; and, enabled, not paused and not erased, those
   * with `passedSlotAt`, with `nextFireAt` reached, or with a buffered slot. The longest due first, those with a buffered slot
   * alone after all others. Of two claimers one gets a schedule, for as long as its `holdFor` says.
   */
  abstract claimDue(
    application: string,
    options: ScheduleClaimOptions,
  ): Promise<readonly ClaimedSchedule[]>;

  /**
   * Writes the slot about to fire, before its execution is enqueued, with the slots skipped on the way to it (`skipped`, kept as
   * given until the reservation is settled) and where the schedule goes on after it (`next`); refused as `ReserveFireOutcome`
   * says. A fire that is reserved already stays as it is, and so does the row.
   *
   * Any answer but `reserved` says for certain that this call wrote nothing: the caller closes the execution's id. A store that
   * asks its database again after a lost answer rejects when it cannot tell whether the first try landed.
   */
  abstract reserveFire(claim: ScheduleClaim, fire: FireToReserve): Promise<ReserveFireOutcome>;

  /**
   * Writes what the claimer decided, adds the fire to the ledger (a slot already there stays as it is) and releases the claim.
   * A reserved fire is never dropped in silence: the evaluation fires its slot — for the tenant it was reserved for — or names
   * it as `givenUp`. `lastSlotAt` never goes back.
   *
   * A fire whose tree was erased since — its fence says so, as it does to the root queue — is committed like any other but
   * for the ledger, which gets no row of it: the erasure is past this store and would not come for it.
   */
  abstract commitEvaluation(
    claim: ScheduleClaim,
    evaluation: ScheduleEvaluation,
  ): Promise<CommitEvaluationOutcome>;

  /**
   * Writes that the reserved fire never will be, under the claim and before its execution is cancelled; the claim goes on. From
   * here on every claimer may only cancel that execution and commit: `reserveFire` refuses its id, a pause does not keep it. So
   * a claimer that stalls between the two, and cancels when others have long gone on, cancels nothing that fired.
   */
  abstract giveUpReservation(claim: ScheduleClaim): Promise<GiveUpReservationOutcome>;

  /**
   * Leaves the reserved fire of a paused schedule to whoever lifts the pause, and releases the claim: the claimer found that
   * its execution was not queued. No one claims the schedule for it until then.
   */
  abstract holdReservation(claim: ScheduleClaim): Promise<HoldReservationOutcome>;

  /**
   * Pauses a schedule, or gives a paused one new words, and ends the claim: what was being evaluated writes nothing more, and
   * a fire it reserved is settled by the next claimer. With `expectedTenantId`, a schedule that belongs to another tenant
   * answers `"unknown"`, as one that is not there does, before `erasedAt` is looked at. An erased schedule is refused.
   */
  abstract pause(
    key: ScheduleKey,
    reason?: string,
    expectedTenantId?: string,
  ): Promise<PauseScheduleOutcome>;

  /**
   * Lifts a pause and ends the claim: the row's `resumed` tells the next evaluation what to do with the slots that came due by
   * now. A schedule that knew no next slot is looked at again. With `expectedTenantId`, a schedule that belongs to another
   * tenant answers `"unknown"`, as one that is not there does, before `erasedAt` is looked at. An erased schedule is refused.
   */
  abstract resume(
    key: ScheduleKey,
    options: Pick<ScheduleResumption, "catchesUp"> & {
      readonly expectedTenantId?: string | undefined;
    },
  ): Promise<ResumeScheduleOutcome>;

  /**
   * Names a run that no slot started as the schedule's active one, for its overlap policy to wait for, and ends the claim: an
   * evaluation that read the row before knew nothing of it. One step, and only when the row is `run.tenantId`'s, is not erased and
   * its `activeExecutionId` is still exactly `run.instead`; `false`: it was not, and nothing was written.
   */
  abstract nameActive(key: ScheduleKey, run: RunToName): Promise<boolean>;

  /**
   * How many of the application's schedules wait for a worker now, claimed or not: a slot buffered behind an execution that a
   * worker runs is not counted.
   */
  abstract countDue(application: string): Promise<number>;

  /**
   * The roots the open reservations of every application name, held ones too: the root queue keeps their rows past the
   * retention, for the row is what says that the reserved slot was started.
   */
  abstract findReservedRoots(): Promise<readonly ReservedRoot[]>;

  /** Removes the application's fires of slots before `cutoff`; how many went. */
  abstract deleteFiresBefore(application: string, cutoff: Date): Promise<number>;

  /**
   * Erases by the data map (#1471, ADR-0037). A tenant's erasure also ends its schedules: paused, `erasedAt` set, nothing
   * reserved or buffered, every claim over; of a schedule that moved to another tenant only what it had reserved goes. The tenant stays marked, with or without a schedule: no declaration gives it one.
   */
  abstract eraseData(target: ErasureTarget): Promise<StoreErasure>;

  /** Takes the mark off a tenant that begins anew: the next declaration may give it schedules. `false`: it was not marked. */
  abstract readmitTenant(tenantId: string): Promise<boolean>;
}
