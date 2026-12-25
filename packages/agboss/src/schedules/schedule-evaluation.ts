import type { NamedRoot, ScheduledRoots } from "../app/scheduled-root.js";
import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type {
  ClaimedSchedule,
  ReservedFire,
  ScheduleEvaluation,
  ScheduleRecord,
  ScheduleRepository,
} from "../infrastructure/schedule.repository.js";
import type { DeclaredSchedule } from "./declared-schedule.js";
import { dateOf, storedNext } from "./schedule-next.js";
import { ScheduleOverlapPolicy } from "./schedule-policies.js";
import {
  added,
  type SchedulePlan,
  type SchedulePlanInput,
  type ScheduleSkipReason,
} from "./schedule-plan.js";
import { reported, type ScheduleReport } from "./schedule-report.js";
import type { EvaluationTime } from "./schedule-timeout.js";
import type { WaitingRoot } from "./waiting-run.js";

/** One look at one claimed schedule (#1615): what it is made of, and how its decision is written and told. */

export interface ScheduleFiringParts {
  readonly application: string;
  readonly store: Pick<
    ScheduleRepository,
    "reserveFire" | "commitEvaluation" | "holdReservation" | "giveUpReservation"
  >;
  readonly schedules: ReadonlyMap<string, DeclaredSchedule>;
  readonly roots: {
    /** The calls of a workflow; for one the build no longer has, those of another: enough to give a root up. */
    of(workflow: string): Promise<ScheduledRoots>;
    /** Whether the root was queued, by its row or its record. */
    isThere(root: NamedRoot): Promise<boolean>;
    isLive(root: NamedRoot): Promise<boolean>;
    /** The run, while it is queued and no worker has started it. */
    waitingOf(root: NamedRoot): Promise<WaitingRoot | undefined>;
  };
  /** The time an evaluation is cut off by. The slots are told in the store's: that of the claim. */
  readonly timer: Clock;
  readonly log: FrameworkLog;
  /** Aborted when the instance stops: a slot that is not reserved yet is left to another instance. */
  readonly stopping: AbortSignal;
  readonly onReport?: ((report: ScheduleReport) => void) | undefined;
}

/** One evaluation: the claim, the schedule as this build declares it, its time; it looks from the instant of the claim. */
export interface Evaluation extends ClaimedSchedule {
  readonly declared: DeclaredSchedule;
  readonly time: EvaluationTime;
  readonly plan: SchedulePlanInput;
}

/** What a commit says besides the plan. */
type Settlement = Pick<ScheduleEvaluation, "fired" | "givenUp" | "resumed" | "activeExecutionId">;

/** The evaluation that changes nothing and gives the claim back. */
export const unchanged = (record: ScheduleRecord): ScheduleEvaluation => ({
  ...{ nextFireAt: record.nextFireAt, nextSlotAt: record.nextSlotAt, search: record.search },
  passedSlotAt: record.passedSlotAt,
  activeExecutionId: record.activeExecutionId,
  bufferedSlotAt: record.bufferedSlotAt,
  resumed: record.resumed,
});

/** The execution the row still names after a look that starts none: one that is over is forgotten. */
export function activeAfter({ record, plan, declared }: Evaluation): string | undefined {
  const isAsked = declared.meta.overlapPolicy !== ScheduleOverlapPolicy.AllowParallel;
  return isAsked && !plan.isActive ? undefined : record.activeExecutionId;
}

/** The plan with one more slot that started nothing. */
export const withSkipped = (plan: SchedulePlan, reason: ScheduleSkipReason): SchedulePlan => ({
  ...plan,
  skipped: added(plan.skipped, reason, 1),
});

const reportOf = (
  { schedules }: ScheduleFiringParts,
  { schedule, tenantId, workflow, start }: ScheduleRecord,
  plan: SchedulePlan,
  fired: ScheduleEvaluation["fired"],
): ScheduleReport => ({
  ...{ schedule, tenantId, workflow, start, fired },
  ...{ skipped: plan.skipped, dormant: plan.dormant, nextFireAt: dateOf(plan.nextFireAt) },
  uncounted: plan.uncounted,
  window: schedules.get(schedule)?.meta.calendarSearchWindow,
});

/** The decision written, then told; whether it was: under a lost claim another instance decides. */
export async function committed(
  parts: ScheduleFiringParts,
  { claim, record }: ClaimedSchedule,
  plan: SchedulePlan,
  settlement: Settlement,
): Promise<boolean> {
  const { store, log, onReport } = parts;
  const report = reportOf(parts, record, plan, settlement.fired);
  const outcome = await store
    .commitEvaluation(claim, {
      ...storedNext(plan),
      lastSlotAt: dateOf(plan.lastSlotAt),
      passedSlotAt: dateOf(plan.passedSlotAt),
      bufferedSlotAt: dateOf(plan.bufferedSlotAt),
      ...settlement,
    })
    .catch((error: unknown) => {
      // written or not, nobody knows: the dropped slots are said and counted now, perhaps once more by the next look, never not at all. A fire is not: the look that finishes it counts it, and when the commit did land there is none, so that one fire is not counted
      reported(log, report);
      onReport?.({ ...report, fired: undefined });
      throw error;
    });
  if (outcome !== "committed") return false;
  reported(log, report);
  onReport?.(report);
  return true;
}

/** A slot whose root is queued, written into the ledger. */
export async function committedFire(
  parts: ScheduleFiringParts,
  claimed: ClaimedSchedule,
  plan: SchedulePlan,
  { slotAt, executionId }: ReservedFire,
): Promise<void> {
  const { record, claimedAt } = claimed;
  const { reserved, tenantId } = record;
  // a run of the tenant the schedule left is not one its overlap policy waits for
  const isOwn = reserved === undefined || reserved.tenantId === tenantId;
  await committed(parts, claimed, plan, {
    fired: { slotAt, executionId, firedAt: claimedAt },
    activeExecutionId: isOwn ? executionId : record.activeExecutionId,
    // slots that came due during a lifted pause are still to be passed over: only the reserved one was looked at
    resumed: reserved === undefined ? undefined : record.resumed,
  });
}
