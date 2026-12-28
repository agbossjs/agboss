import type { NamedRoot } from "../app/scheduled-root.js";
import { ApplicationStoppingError } from "../core/errors.js";
import type { ClaimedSchedule, ScheduleRecord } from "../infrastructure/schedule.repository.js";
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
import { evaluationTimeOf } from "./schedule-timeout.js";
import { WaitingRuns } from "./waiting-run.js";

/**
 * One look at one claimed schedule (#1615), carried out. A fire is, in this order: the calendar and `buildInput` (nothing is
 * written), the root opened (its id claimed), the slot reserved with that id, the root queued under the slot's key, the
 * evaluation committed. Whoever dies on the way leaves the claim, which runs out, and after the reservation the slot and
 * the id: the next instance finishes that very slot under that very id, or — too late for it — cancels the id's tree and
 * then gives the slot up. A write under a claim that another instance took over since is refused, and nothing is done twice.
 */

// Stryker disable next-line StringLiteral: equivalent: activeOf is only called when record.activeExecutionId is defined
const activeOf = ({ tenantId, activeExecutionId = "" }: ScheduleRecord): NamedRoot => ({
  tenantId,
  executionId: activeExecutionId,
});

/** Whether the claim is for a reservation the schedule left behind: it was disabled, dropped or moved, or its tenant erased. */
const isLeftOver = ({ reserved, isEnabled, tenantId }: ScheduleRecord): boolean =>
  reserved !== undefined && (!isEnabled || reserved.tenantId !== tenantId);

export class ScheduleFiring {
  /** The schedules whose row says something else than this instance: each warned of once. */
  readonly #foreign = new Set<string>();

  readonly #waiting: WaitingRuns;

  constructor(private readonly parts: ScheduleFiringParts) {
    this.#waiting = new WaitingRuns(parts);
  }

  /** Carries one claimed schedule out. It never rejects: a failure is logged, and the claim that runs out is the retry. */
  async evaluate(claimed: ClaimedSchedule): Promise<void> {
    const { timer, stopping } = this.parts;
    const { record } = claimed;
    const known = this.parts.schedules.get(record.schedule);
    const declared = known?.isAsStored(record) === true ? known : undefined;
    // another definition under this very build is another instance's to fire; what stopped is anybody's to settle
    if (declared === undefined && !isLeftOver(record)) {
      this.#warnForeign(record);
      return;
    }
    const time = declared && evaluationTimeOf(timer, declared.meta.timeout, stopping);
    try {
      await this.#look(claimed, declared && time && { declared, time });
    } catch (error) {
      await this.#failed(claimed, error);
    } finally {
      time?.release();
    }
  }

  async #failed({ claim, record }: ClaimedSchedule, error: unknown): Promise<void> {
    const { log, stopping, store } = this.parts;
    if (stopping.aborted || error instanceof ApplicationStoppingError) {
      // an instance that stops gives its claim back; one with a fire reserved runs out, and that fire is finished then
      await store.commitEvaluation(claim, unchanged(record)).catch(() => undefined);
      return;
    }
    log.error(
      "schedule.evaluation-failed",
      `${record.schedule} could not be evaluated; it is tried again once its claim is over: ${String(error)}`,
      { tenantId: record.tenantId },
    );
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
    { declared, time }: Pick<Evaluation, "declared" | "time">,
  ): Promise<Evaluation> {
    const { record, claimedAt } = claimed;
    const { meta } = declared;
    const isOverlapAsked =
      record.activeExecutionId !== undefined &&
      meta.overlapPolicy !== ScheduleOverlapPolicy.AllowParallel;
    const plan: SchedulePlanInput = {
      ...{ record, meta },
      options: declared.searchIn(time),
      now: claimedAt.getTime(),
      // an execution that ends while it is asked about is read as live: the slot is dropped or kept, never run beside it
      isActive: isOverlapAsked && (await this.parts.roots.isLive(activeOf(record))),
    };
    return { ...claimed, declared, time, plan };
  }

  async #look(
    claimed: ClaimedSchedule,
    own: Pick<Evaluation, "declared" | "time"> | undefined,
  ): Promise<void> {
    const evaluation = own && (await this.#evaluationOf(claimed, own));
    await this.#decided(claimed, evaluation);
    if (evaluation?.plan.isActive === true)
      await this.#waiting.look(claimed.record, claimed.claimedAt);
  }

  async #decided(claimed: ClaimedSchedule, evaluation: Evaluation | undefined): Promise<void> {
    const { parts } = this;
    const { reserved } = claimed.record;
    if (reserved !== undefined) {
      await settledReservation(parts, claimed, evaluation, reserved);
      return;
    }
    if (evaluation === undefined) return;
    const plan = await schedulePlanOf(evaluation.plan);
    if (plan.fire === undefined) {
      await committed(parts, evaluation, plan, { activeExecutionId: activeAfter(evaluation) });
      return;
    }
    const { slotAt, isBufferedCatchUp } = plan.fire;
    await firedSlot(parts, evaluation, plan, { slotAt: new Date(slotAt), isBufferedCatchUp });
  }
}
