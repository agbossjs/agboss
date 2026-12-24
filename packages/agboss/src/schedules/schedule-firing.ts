import type { NamedRoot } from "../app/scheduled-root.js";
import { ApplicationStoppingError } from "../core/errors.js";
import type { ClaimedSchedule, ScheduleRecord } from "../infrastructure/schedule.repository.js";
import type { DeclaredSchedule } from "./declared-schedule.js";
import {
  activeAfter,
  committed,
  unchanged,
  type Evaluation,
  type ScheduleFiringParts,
} from "./schedule-evaluation.js";
import { firedSlot } from "./schedule-fire.js";
import { schedulePlanOf, type SchedulePlanInput } from "./schedule-plan.js";
import { ScheduleOverlapPolicy } from "./schedule-policies.js";
import { settledReservation } from "./schedule-reserved.js";
import { evaluationTimeOf, type EvaluationTime } from "./schedule-timeout.js";

/**
 * One look at one claimed schedule (#1615), carried out. A fire is, in this order: the calendar and `buildInput` (nothing is
 * written), the root opened (its id claimed), the slot reserved with that id, the root queued under the slot's key, the
 * evaluation committed. Whoever dies on the way leaves the claim, which runs out, and after the reservation the slot and
 * the id: the next instance finishes that very slot under that very id, or — too late for it — cancels the id's tree and
 * then gives the slot up. A write under a claim that another instance took over since is refused, and nothing is done twice.
 */

export class ScheduleFiring {
  /** The schedules whose row says something else than this instance: each warned of once. */
  readonly #foreign = new Set<string>();

  constructor(private readonly parts: ScheduleFiringParts) {}

  /** Carries one claimed schedule out. It never rejects: a failure is logged, and the claim that runs out is the retry. */
  async evaluate(claimed: ClaimedSchedule): Promise<void> {
    const { log, timer, stopping } = this.parts;
    const { record } = claimed;
    const declared = this.parts.schedules.get(record.schedule);
    if (declared?.isAsStored(record) !== true) {
      this.#warnForeign(record);
      return;
    }
    const time = evaluationTimeOf(timer, declared.meta.timeout, stopping);
    try {
      await this.#look(await this.#evaluationOf(claimed, declared, time));
    } catch (error) {
      if (stopping.aborted || error instanceof ApplicationStoppingError) {
        // an instance that stops gives its claim back; one with a fire reserved runs out, and that fire is finished then
        await this.parts.store
          .commitEvaluation(claimed.claim, unchanged(record))
          .catch(() => undefined);
        return;
      }
      log.error(
        "schedule.evaluation-failed",
        `${record.schedule} could not be evaluated; it is tried again once its claim is over: ${String(error)}`,
        { tenantId: record.tenantId },
      );
    } finally {
      time.release();
    }
  }

  #warnForeign({ schedule, tenantId }: ScheduleRecord): void {
    if (this.#foreign.has(schedule)) return;
    this.#foreign.add(schedule);
    this.parts.log.warn(
      "schedule.definition-mismatch",
      `${schedule}: the store holds another definition of it under this very build, and this instance does not fire it — two deployments of one build differ in their schedules`,
      { tenantId },
    );
  }

  async #evaluationOf(
    claimed: ClaimedSchedule,
    declared: DeclaredSchedule,
    time: EvaluationTime,
  ): Promise<Evaluation> {
    const { record } = claimed;
    const { meta, slots } = declared;
    const now = this.parts.clock.now();
    const calendar = declared.calendarIn(time);
    const isOverlapAsked =
      record.activeExecutionId !== undefined &&
      meta.overlapPolicy !== ScheduleOverlapPolicy.AllowParallel;
    const plan: SchedulePlanInput = {
      record,
      meta,
      options: {
        slots,
        policy: meta.whenNonWorking,
        calendarSearchWindow: meta.calendarSearchWindow,
        ...(calendar === undefined ? {} : { calendar }),
      },
      now: now.getTime(),
      // an execution that ends while it is asked about is read as live: the slot is dropped or kept, never run beside it
      isActive: isOverlapAsked && (await this.parts.roots.isLive(this.#activeOf(record))),
    };
    return { ...claimed, declared, now, time, plan };
  }

  readonly #activeOf = ({ tenantId, activeExecutionId = "" }: ScheduleRecord): NamedRoot => ({
    tenantId,
    executionId: activeExecutionId,
  });

  async #look(evaluation: Evaluation): Promise<void> {
    const { parts } = this;
    const { reserved } = evaluation.record;
    if (reserved !== undefined) {
      await settledReservation(parts, evaluation, reserved);
      return;
    }
    const plan = await schedulePlanOf(evaluation.plan);
    if (plan.fire === undefined) {
      await committed(parts, evaluation, plan, { activeExecutionId: activeAfter(evaluation) });
      return;
    }
    const { slotAt, isBufferedCatchUp } = plan.fire;
    await firedSlot(parts, evaluation, plan, { slotAt: new Date(slotAt), isBufferedCatchUp });
  }
}
