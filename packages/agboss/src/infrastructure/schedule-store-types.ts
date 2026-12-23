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
  /** The tenant was erased: it never fires again. */
  readonly erasedAt?: Date | undefined;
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
  /** When the claim is over by itself: a crashed instance's schedule is taken again. */
  readonly until: Date;
  /** At most this many, the longest due first. */
  readonly limit: number;
}

/** What came of asking to fire a slot. */
export type ReserveFireOutcome =
  | { readonly kind: "reserved" }
  /** The slot fired already, as this execution: nothing was written. */
  | { readonly kind: "already-fired"; readonly executionId: string }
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
  /** The slot whose execution is in the root queue. */
  readonly fired?: (ReservedFire & { readonly firedAt: Date }) | undefined;
}

export type CommitEvaluationOutcome = "committed" | "claim-lost";

export type PauseScheduleOutcome = "updated" | "unknown" | "erased";
