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
import { ScheduleOverlapPolicy } from "./schedule-policies.js";
import type { SchedulePlan, SchedulePlanInput } from "./schedule-plan.js";
import { reported, type ScheduleReport } from "./schedule-report.js";
import type { EvaluationTime } from "./schedule-timeout.js";

/** One look at one claimed schedule (#1615): what it is made of, and how its decision is written and told. */

export interface ScheduleFiringParts {
  readonly application: string;
  readonly store: Pick<ScheduleRepository, "reserveFire" | "commitEvaluation">;
  readonly schedules: ReadonlyMap<string, DeclaredSchedule>;
  readonly roots: {
    of(workflow: string): Promise<ScheduledRoots>;
    /** Whether the root was queued, by its row or its record. */
    isThere(root: NamedRoot): Promise<boolean>;
    isLive(root: NamedRoot): Promise<boolean>;
  };
  /** The time the slots are told in. */
  readonly clock: Clock;
  /** The time an evaluation is cut off by. */
  readonly timer: Clock;
  readonly log: FrameworkLog;
  /** Aborted when the instance stops: a slot that is not reserved yet is left to another instance. */
  readonly stopping: AbortSignal;
  readonly onReport?: ((report: ScheduleReport) => void) | undefined;
}

/** One evaluation: the claim, the schedule as this build declares it, the instant it looks from, its time. */
export interface Evaluation extends ClaimedSchedule {
  readonly declared: DeclaredSchedule;
  readonly now: Date;
  readonly time: EvaluationTime;
  readonly plan: SchedulePlanInput;
}

/** What a commit says besides the plan. */
type Settlement = Pick<ScheduleEvaluation, "fired" | "givenUp" | "resumed" | "activeExecutionId">;

const dateOf = (at: number | undefined): Date | undefined =>
  at === undefined ? undefined : new Date(at);

/** The evaluation that changes nothing and gives the claim back. */
export const unchanged = (record: ScheduleRecord): ScheduleEvaluation => ({
  nextFireAt: record.nextFireAt,
  activeExecutionId: record.activeExecutionId,
  bufferedSlotAt: record.bufferedSlotAt,
  resumed: record.resumed,
});

/** The execution the row still names after a look that starts none: one that is over is forgotten. */
export function activeAfter({ record, plan, declared }: Evaluation): string | undefined {
  const isAsked = declared.meta.overlapPolicy !== ScheduleOverlapPolicy.AllowParallel;
  return isAsked && !plan.isActive ? undefined : record.activeExecutionId;
}

/** The decision written, then told; whether it was: under a lost claim another instance decides. */
export async function committed(
  { store, log, onReport }: ScheduleFiringParts,
  { claim, record, declared }: Evaluation,
  plan: SchedulePlan,
  settlement: Settlement,
): Promise<boolean> {
  const { workflow, meta } = declared;
  const report: ScheduleReport = {
    ...{ schedule: meta.name, tenantId: record.tenantId, workflow, start: record.start },
    ...{ fired: settlement.fired, skipped: plan.skipped },
    ...{ dormant: plan.dormant, nextFireAt: dateOf(plan.nextFireAt) },
  };
  const outcome = await store
    .commitEvaluation(claim, {
      nextFireAt: dateOf(plan.nextFireAt),
      lastSlotAt: dateOf(plan.lastSlotAt),
      bufferedSlotAt: dateOf(plan.bufferedSlotAt),
      ...settlement,
    })
    .catch((error: unknown) => {
      // written or not, nobody knows: the dropped slots are said now, perhaps once more by the next look, never not at all
      reported(log, report);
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
  evaluation: Evaluation,
  plan: SchedulePlan,
  fire: ReservedFire,
): Promise<void> {
  const { record, now } = evaluation;
  await committed(parts, evaluation, plan, {
    fired: { ...fire, firedAt: now },
    activeExecutionId: fire.executionId,
    // slots that came due during a lifted pause are still to be passed over: only the reserved one was looked at
    resumed: record.reserved === undefined ? undefined : record.resumed,
  });
}
