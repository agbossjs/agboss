import type { ScheduleOverlapPolicy } from "../schedules/schedule-policies.js";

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

/** A `@Schedule` as a build declares it, its profile's changes included. */
export interface ScheduleDefinition {
  readonly schedule: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly start: string;
  /** What decides the slots, as one text: a change of it takes `nextFireAt` anew. */
  readonly cadence: string;
  readonly timeZone: string;
  readonly overlapPolicy: ScheduleOverlapPolicy;
  readonly isEnabled: boolean;
  /** When it is due first, counted from now; none = the cadence has no more slots. */
  readonly nextFireAt?: Date | undefined;
}

/** A slot about to fire: written before its execution is enqueued, so that a crash in between is finished, not forgotten. */
export interface ReservedFire {
  readonly slotAt: Date;
  readonly executionId: string;
}

/** How a row came to a build of a lower sequence (#1615): the newer build that declared it had no live worker left. */
export interface ScheduleTakeover {
  /** The build it was taken from. */
  readonly from: ScheduleBuild;
  readonly at: Date;
}

/** A pause that was lifted, until the next evaluation has read it. */
export interface ScheduleResumption {
  readonly at: Date;
  /** `true`: the latest slot missed by `at` fires, whatever its age; `false`: none of them does. */
  readonly catchesUp: boolean;
}

/** A schedule as the store holds it. */
export interface ScheduleRecord extends ScheduleKey, Omit<ScheduleDefinition, "schedule"> {
  readonly isPaused: boolean;
  /** An operator's words: cleared by the tenant's erasure. */
  readonly pauseReason?: string | undefined;
  readonly lastSlotAt?: Date | undefined;
  readonly lastFiredAt?: Date | undefined;
  /** The last execution it started, until an evaluation finds it over. */
  readonly activeExecutionId?: string | undefined;
  /** The one slot kept while the active execution runs (`BufferOne`). */
  readonly bufferedSlotAt?: Date | undefined;
  readonly reserved?: ReservedFire | undefined;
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

/** What a declaration did besides writing what it says. */
export interface ScheduleDeclareOutcome {
  /** The rows it took over from a build of `rolledBack`. */
  readonly takenOver: readonly { readonly schedule: string; readonly from: ScheduleBuild }[];
  /** The schedules of an erased tenant: not written, and stopped where a row was there. */
  readonly refused: readonly string[];
}

/** The right to evaluate one schedule: a newer claim, a changed definition or an erasure ends it. */
export interface ScheduleClaim extends ScheduleKey {
  readonly token: number;
}

export interface ClaimedSchedule {
  readonly record: ScheduleRecord;
  readonly claim: ScheduleClaim;
}

export interface ScheduleClaimOptions {
  readonly instanceId: string;
  /** The claimer's build: it takes only the schedules its own build declared. */
  readonly build?: ScheduleBuild | undefined;
  /** What is due at this instant, and whose claims are over. */
  readonly now: Date;
  /**
   * When the claim of a schedule is over by itself, by the schedule's name: a crashed instance's schedule is taken again. A
   * schedule whose evaluation may take long is held longer, and no other one with it.
   */
  readonly until: (schedule: string) => Date;
  /** At most this many, the longest due first. */
  readonly limit: number;
  /** Schedules left alone: those the claimer looked at a moment ago, a buffered slot being due at every look. */
  readonly except?: readonly string[] | undefined;
}

/** What came of asking to fire a slot. */
export type ReserveFireOutcome =
  | { readonly kind: "reserved" }
  /** The slot fired already, as this execution: nothing was written. */
  | { readonly kind: "already-fired"; readonly executionId: string }
  /** Another fire is reserved and nothing says what came of it: it is finished or given up first. */
  | { readonly kind: "reservation-open"; readonly reserved: ReservedFire }
  /** It was paused or disabled since it was claimed. */
  | { readonly kind: "stopped" }
  /** Another instance took it, its definition changed, or its tenant was erased. */
  | { readonly kind: "claim-lost" };

/** What an evaluation decided: written whole, and the claim released. */
export interface ScheduleEvaluation {
  readonly nextFireAt: Date | undefined;
  /** The latest slot looked at; absent = as it was. */
  readonly lastSlotAt?: Date | undefined;
  readonly activeExecutionId: string | undefined;
  readonly bufferedSlotAt: Date | undefined;
  /** The lifted pause while it is not read to its end (a reserved fire is settled first); absent = it was. */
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

/** `not-paused`: there was no pause to lift, and nothing was written. */
export type ResumeScheduleOutcome = "updated" | "not-paused" | "unknown" | "erased";

export type PauseScheduleOutcome = "updated" | "unknown" | "erased";
