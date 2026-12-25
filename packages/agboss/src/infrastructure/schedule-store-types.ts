import type { ScheduleOverlapPolicy } from "../schedules/schedule-policies.js";
import type { Milliseconds } from "../units/index.js";

/** What the store of the schedules keeps and answers (#1615): a row per `@Schedule` and a ledger of the slots that fired. */

/** One schedule of one application. */
export interface ScheduleKey {
  readonly application: string;
  readonly schedule: string;
}

/** The build that wrote a row (#1465): a lower `buildSequence` never overwrites a higher one's. */
export interface ScheduleBuild {
  readonly buildId: string;
  readonly buildSequence: number;
}

/** Where the search for a slot the calendar leaves open stands, when one evaluation did not reach its end. */
export interface ScheduleSearch {
  /** The raw slot the calendar is asked about next: every one before it is closed. */
  readonly slotAt: Date;
  /** The end of the search's window. */
  readonly until: Date;
}

/** Where a schedule goes on. */
export interface ScheduleNext {
  /** When it is looked at again; none = it is dormant, or its cadence has no more slots. */
  readonly nextFireAt?: Date | undefined;
  /**
   * The slot that look is for, the identity it fires under: it lies before `nextFireAt` when the calendar deferred it. None
   * when no slot is known to come: the look goes on with `search`, or begins after `lastSlotAt`.
   */
  readonly nextSlotAt?: Date | undefined;
  readonly search?: ScheduleSearch | undefined;
}

/** The same with every field said, `undefined` too: what a write leaves nothing out of. */
export type WholeScheduleNext = {
  readonly [Field in keyof Required<ScheduleNext>]: ScheduleNext[Field];
};

/** A `@Schedule` as a build declares it, its profile's changes included; its next slot is counted from now. */
export interface ScheduleDefinition extends ScheduleNext {
  readonly schedule: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly start: string;
  /** What decides the slots, as one text: a change of it, of the zone or of the calendar takes the next slot anew. */
  readonly cadence: string;
  readonly timeZone: string;
  /** Which of the slots its calendar lets through, as one text; `none` without a calendar. */
  readonly calendar: string;
  readonly overlapPolicy: ScheduleOverlapPolicy;
  readonly isEnabled: boolean;
}

/** A slot about to fire: written before its execution is enqueued, so that a crash in between is finished, not forgotten. */
export interface ReservedFire {
  readonly slotAt: Date;
  readonly executionId: string;
}

/** The execution a reserved fire names. */
export interface ReservedRoot {
  readonly tenantId: string;
  readonly executionId: string;
}

/** How many slots started nothing, by the reason the scheduler gives: the store keeps it as it is and reads nothing in it. */
export type SkippedSlotCounts = Readonly<Partial<Record<string, number>>>;

/** Slots that started nothing and that nobody can count: they are of a cadence the claimer's build cannot read. */
export interface UncountedSlots {
  readonly from: Date;
  readonly until: Date;
  readonly cadence: string;
}

/** The fire a claimer reserves, and what its look skipped on the way to it: written down with the reservation, told when it is settled. */
export interface FireToReserve extends ReservedFire {
  /** None by default. */
  readonly skipped?: SkippedSlotCounts | undefined;
  readonly uncounted?: UncountedSlots | undefined;
  /**
   * Where the schedule goes on after the slot: written on the row with the reservation, so that a declaration sees the slots
   * that come after it. Absent = where it was: a buffered slot fires beside what is due next.
   */
  readonly next?: ScheduleNext | undefined;
}

/** A reserved fire as the row keeps it. */
export interface OpenReservation extends ReservedFire {
  /**
   * What the look that reserved it skipped. Nobody can count that again once the cadence is another one, so whoever settles the
   * reservation tells it; a declaration that drops slots says nothing of those up to the reserved one.
   */
  readonly skipped: SkippedSlotCounts;
  /** Those of them that have no number: kept and told as `skipped` is. */
  readonly uncounted?: UncountedSlots | undefined;
  /** Whose execution it is: a schedule that moved to another tenant still settles what it reserved for the first. */
  readonly tenantId: string;
  /** It was looked at during a pause and its execution was not queued: whoever lifts the pause decides on the slot. */
  readonly isHeld: boolean;
  /**
   * A claimer decided that it does not fire (`giveUpReservation`): whoever claims it next cancels the execution as well and
   * fires nothing under its id, whatever became of the schedule since.
   */
  readonly isGivenUp: boolean;
}

/** How a row came to a build of a lower sequence (#1615): the newer build that declared it had no live worker left. */
export interface ScheduleTakeover {
  /** The build it was taken from. */
  readonly from: ScheduleBuild;
  readonly at: Date;
}

/** A pause that was lifted, until the next evaluation has read it. */
export interface ScheduleResumption {
  /** When it was lifted, by the store's clock. */
  readonly at: Date;
  /** `true`: the latest slot missed by `at` fires, whatever its age; `false`: none of them does. */
  readonly catchesUp: boolean;
}

/**
 * The slots that had come after one nobody looked at, when a declaration changed, stopped or moved its schedule (#1615): the
 * store names their cadence and its end, and the scheduler counts them.
 */
export interface SlotRest {
  /** The time of the declaration, the store's. */
  readonly until: Date;
  /** The cadence they are of, as the row had it. */
  readonly cadence: string;
  /**
   * Set when the first slot waited for its calendar since before the cadence was the schedule's: the row's `cadenceSince`. The
   * others came after it.
   */
  readonly since?: Date | undefined;
}

/** A schedule as the store holds it. */
export interface ScheduleRecord extends ScheduleKey, Omit<ScheduleDefinition, "schedule"> {
  /**
   * Since when the row has these slots, by the store's clock: written by the first declaration of an enabled schedule and by
   * each that takes its next slot anew. Up to it the slots are those of the cadence before, whatever the clock of the declaring instance said.
   * Absent = it was never enabled.
   */
  readonly cadenceSince?: Date | undefined;
  readonly isPaused: boolean;
  /** An operator's words: cleared by the tenant's erasure. */
  readonly pauseReason?: string | undefined;
  /**
   * The slot that had come when a declaration changed the slots, not looked at yet: the next evaluation fires it when the new
   * definition has it too, and else says that it was missed.
   */
  readonly passedSlotAt?: Date | undefined;
  /** The slots of the former cadence that came after `passedSlotAt`; there and gone with it. */
  readonly passedRest?: SlotRest | undefined;
  /** The latest slot looked at: no slot up to it fires any more. It outlives a move to another tenant and an erasure. */
  readonly lastSlotAt?: Date | undefined;
  /** The latest slot a declaration dropped: it had come, and the schedule was disabled or moved before anyone looked. */
  readonly droppedSlotAt?: Date | undefined;
  readonly lastFiredAt?: Date | undefined;
  /** The last execution it started, until an evaluation finds it over. */
  readonly activeExecutionId?: string | undefined;
  /** The one slot kept while the active execution runs (`BufferOne`). */
  readonly bufferedSlotAt?: Date | undefined;
  readonly reserved?: OpenReservation | undefined;
  readonly build?: ScheduleBuild | undefined;
  /** Set while an older build runs it after a rollback; gone with the next declaration of another build. */
  readonly takeover?: ScheduleTakeover | undefined;
  readonly resumed?: ScheduleResumption | undefined;
  /** The tenant was erased: it never fires again. */
  readonly erasedAt?: Date | undefined;
}

export interface ScheduleDeclareOptions {
  /**
   * The builds of a higher sequence that have no live worker (a rollback): the declaration writes over their rows, and over
   * no other build's. A build that is alive is never named here.
   */
  readonly rolledBack?: readonly ScheduleBuild[] | undefined;
}

/** A slot a declaration dropped: it had come, or was kept for later, and the schedule is disabled, moved or keeps none now. */
export interface DroppedSlot {
  readonly schedule: string;
  readonly tenantId: string;
  readonly slotAt: Date;
  /** Those that came after it and were dropped with it; absent = it alone. */
  readonly rest?: SlotRest | undefined;
}

/** What a declaration did besides writing what it says. */
export interface ScheduleDeclareOutcome {
  /** The rows it took over from a build of `rolledBack`. */
  readonly takenOver: readonly { readonly schedule: string; readonly from: ScheduleBuild }[];
  /** The schedules of an erased tenant: not written, and stopped where a row was there. */
  readonly refused: readonly string[];
  readonly dropped: readonly DroppedSlot[];
}

/** The right to evaluate one schedule: whatever else writes the row ends it — a newer claim, a commit, a changed definition, a pause, an erasure. */
export interface ScheduleClaim extends ScheduleKey {
  readonly token: number;
}

export interface ClaimedSchedule {
  readonly record: ScheduleRecord;
  readonly claim: ScheduleClaim;
  /** The store's time of the claim: what the evaluation takes for now, whatever the claimer's own clock says. */
  readonly claimedAt: Date;
  /** The store's time at which the claim is over: nothing this claimer started may take effect after it. */
  readonly claimedUntil: Date;
}

export interface ScheduleClaimOptions {
  readonly instanceId: string;
  /** The claimer's build: it takes only the schedules its own build declared. */
  readonly build?: ScheduleBuild | undefined;
  /**
   * How long the claim of a schedule holds, by the schedule's name: a crashed instance's schedule is taken again after it. A
   * schedule whose evaluation may take long is held longer, and no other one with it.
   */
  readonly holdFor: (schedule: string) => Milliseconds;
  /** At most this many, the longest due first. */
  readonly limit: number;
  /** Schedules left alone: those the claimer looked at a moment ago, a buffered slot being due at every look. */
  readonly except?: readonly string[] | undefined;
}

/** What came of asking to fire a slot. */
export type ReserveFireOutcome =
  | { readonly kind: "reserved" }
  /**
   * The slot fired already: nothing was written. The execution is named when it is of the schedule's tenant, and `undefined`
   * when the schedule fired the slot for another one.
   */
  | { readonly kind: "already-fired"; readonly executionId: string | undefined }
  /** Another fire is reserved and nothing says what came of it: it is finished or given up first. */
  | { readonly kind: "reservation-open"; readonly reserved: OpenReservation }
  /** It is paused or disabled: it was claimed for its reservation alone. */
  | { readonly kind: "stopped" }
  /** Another instance took it, its definition changed, or its tenant was erased. */
  | { readonly kind: "claim-lost" };

/** What an evaluation decided: written whole, the claim released and over. */
export interface ScheduleEvaluation extends ScheduleNext {
  readonly nextFireAt: Date | undefined;
  /** The passed-over slot while it is not looked at (a reserved fire is settled first); absent = it was. */
  readonly passedSlotAt?: Date | undefined;
  /** The latest slot looked at; absent = as it was. */
  readonly lastSlotAt?: Date | undefined;
  readonly activeExecutionId: string | undefined;
  readonly bufferedSlotAt: Date | undefined;
  /** The lifted pause while it is not read to its end; absent = it was. */
  readonly resumed?: ScheduleResumption | undefined;
  /** The slot whose execution is in the root queue. */
  readonly fired?: (ReservedFire & { readonly firedAt: Date }) | undefined;
  /**
   * The reserved fire that never will be: its execution was cancelled first, durably, so that a worker that stalled before
   * the enqueue starts nothing when it wakes.
   */
  readonly givenUp?: ReservedFire | undefined;
}

export type CommitEvaluationOutcome =
  | "committed"
  | "claim-lost"
  /** A fire is reserved, and the evaluation neither fired its slot nor gave it up: nothing was written. */
  | "reservation-open";

/** A run of a schedule that no slot started: an operator's. */
export interface RunToName {
  /** The tenant it is of: a schedule that moved to another one waits for no run of the first. */
  readonly tenantId: string;
  readonly executionId: string;
  /** What the caller read as the row's `activeExecutionId` and found over; `undefined`: the row named none. */
  readonly instead: string | undefined;
}

/** `not-paused`: there was no pause to lift, and nothing was written. */
export type ResumeScheduleOutcome = "updated" | "not-paused" | "unknown" | "erased";

export type PauseScheduleOutcome = "updated" | "unknown" | "erased";

/** `nothing-reserved`: there is no reservation to give up, and nothing was written. */
export type GiveUpReservationOutcome = "given-up" | "claim-lost" | "nothing-reserved";

/** `nothing-to-hold`: it is not paused, or has no reservation that may still fire; nothing was written. */
export type HoldReservationOutcome = "held" | "claim-lost" | "nothing-to-hold";
