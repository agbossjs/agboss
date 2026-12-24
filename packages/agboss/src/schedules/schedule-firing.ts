import type { OpenedRoot } from "../app/enqueue-row.js";
import type { NamedRoot, ScheduledRoots } from "../app/scheduled-root.js";
import { ApplicationStoppingError } from "../core/errors.js";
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
import { ScheduleCalendarPolicy, ScheduleOverlapPolicy } from "./schedule-policies.js";
import {
  isInTime,
  planPastReserved,
  schedulePlanOf,
  ScheduleSkipReason,
  type SchedulePlan,
  type SchedulePlanInput,
  type SkippedSlots,
} from "./schedule-plan.js";
import { reported, type ScheduleReport } from "./schedule-report.js";
import { evaluationTimeOf, type EvaluationTime } from "./schedule-timeout.js";
import { zoneOf } from "./schedule-cadence.js";

/**
 * One look at one claimed schedule (#1615), carried out. A fire is, in this order: the calendar and `buildInput` (nothing is
 * written), the root opened (its id claimed), the slot reserved with that id, the root queued under the slot's key, the
 * evaluation committed. Whoever dies on the way leaves the claim, which runs out, and after the reservation the slot and
 * the id: the next instance finishes that very slot under that very id, or — too late for it — cancels the id's tree and
 * then gives the slot up. A write under a claim that another instance took over since is refused, and nothing is done twice.
 */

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

/** The slot's key in the root queue: the application, the schedule, the slot's instant. */
export const slotKeyOf = (application: string, schedule: string, slotAt: Date): string =>
  `${application}:${schedule}:${String(slotAt.getTime())}`;

const dateOf = (at: number | undefined): Date | undefined =>
  at === undefined ? undefined : new Date(at);

/** One evaluation: the claim, the schedule as this build declares it, the instant it looks from, its time. */
interface Evaluation extends ClaimedSchedule {
  readonly declared: DeclaredSchedule;
  readonly now: Date;
  readonly time: EvaluationTime;
  readonly plan: SchedulePlanInput;
}

/** What a commit says besides the plan. */
type Settlement = Pick<ScheduleEvaluation, "fired" | "givenUp" | "resumed" | "activeExecutionId">;

/** The evaluation that changes nothing and gives the claim back. */
const unchanged = (record: ScheduleRecord): ScheduleEvaluation => ({
  nextFireAt: record.nextFireAt,
  activeExecutionId: record.activeExecutionId,
  bufferedSlotAt: record.bufferedSlotAt,
  resumed: record.resumed,
});

const withSkipped = (plan: SchedulePlan, reason: ScheduleSkipReason): SchedulePlan => ({
  ...plan,
  skipped: { ...plan.skipped, [reason]: (plan.skipped[reason] ?? 0) + 1 } satisfies SkippedSlots,
});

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
        await this.parts.store.commitEvaluation(claimed.claim, unchanged(record)).catch(() => {});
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
    const { record } = evaluation;
    if (record.reserved !== undefined) {
      await this.#settled(evaluation, record.reserved);
      return;
    }
    const plan = await schedulePlanOf(evaluation.plan);
    if (plan.fire === undefined) {
      await this.#commit(evaluation, plan, {
        activeExecutionId: this.#activeAfter(evaluation),
      });
      return;
    }
    const slotAt = new Date(plan.fire.slotAt);
    await this.#fire(evaluation, plan, { slotAt, isBufferedCatchUp: plan.fire.isBufferedCatchUp });
  }

  /** The execution the row still names after a look that starts none: one that is over is forgotten. */
  #activeAfter({ record, plan, declared }: Evaluation): string | undefined {
    const isAsked = declared.meta.overlapPolicy !== ScheduleOverlapPolicy.AllowParallel;
    return isAsked && !plan.isActive ? undefined : record.activeExecutionId;
  }

  /** A fire an instance that died, or lost an answer, left reserved: it was queued, or it is finished, or given up. */
  async #settled(evaluation: Evaluation, reserved: ReservedFire): Promise<void> {
    const { record, declared } = evaluation;
    const root = { tenantId: record.tenantId, executionId: reserved.executionId };
    const plan = await planPastReserved(evaluation.plan, reserved.slotAt.getTime());
    if (await this.parts.roots.isThere(root)) {
      await this.#commitFired(evaluation, plan, reserved);
      return;
    }
    const isBufferedCatchUp = record.bufferedSlotAt?.getTime() === reserved.slotAt.getTime();
    const late = await this.#lateness(evaluation, reserved.slotAt.getTime(), isBufferedCatchUp);
    if (late === undefined) {
      const { slotAt, executionId } = reserved;
      await this.#fire(evaluation, plan, { slotAt, isBufferedCatchUp, executionId });
      return;
    }
    const roots = await this.parts.roots.of(declared.workflow);
    if ((await roots.giveUp(root)) === "queued") {
      await this.#commitFired(evaluation, plan, reserved);
      return;
    }
    const outcome = await this.#commit(evaluation, withSkipped(plan, late), {
      givenUp: reserved,
      resumed: record.resumed,
      activeExecutionId: this.#activeAfter(evaluation),
    });
    if (outcome)
      this.parts.log.warn(
        "schedule.reservation-given-up",
        `${record.schedule}: its slot ${reserved.slotAt.toISOString()} was reserved by an instance that never queued it, and is too late now (${late}): its execution was cancelled before it began`,
        root,
      );
  }

  /** Why a reserved slot may not fire any more; `undefined` while it may. */
  async #lateness(
    { plan, record }: Evaluation,
    slotAt: number,
    isBufferedCatchUp: boolean,
  ): Promise<ScheduleSkipReason | undefined> {
    const { calendar, policy } = plan.options;
    const defers = policy === ScheduleCalendarPolicy.NextWorkingInstant;
    const dueAt = defers && calendar !== undefined ? await calendar.nextWorkingAt(slotAt) : slotAt;
    const { resumed } = record;
    if (resumed?.catchesUp === false && dueAt <= resumed.at.getTime())
      return ScheduleSkipReason.Paused;
    return isBufferedCatchUp || isInTime(plan, dueAt) ? undefined : ScheduleSkipReason.Misfire;
  }

  /** Opens the slot's root, reserves the slot under its id, queues it, commits. */
  async #fire(
    evaluation: Evaluation,
    plan: SchedulePlan,
    slot: {
      readonly slotAt: Date;
      readonly isBufferedCatchUp: boolean;
      readonly executionId?: string | undefined;
    },
  ): Promise<void> {
    const { claim, record, declared, time } = evaluation;
    const { slotAt, isBufferedCatchUp } = slot;
    const { meta } = declared;
    const tick = {
      scheduleName: meta.name,
      ...{ scheduledFor: slotAt, firedAt: evaluation.now },
      ...{ timeZone: zoneOf(meta), isBufferedCatchUp },
    };
    const input = await time.run(() => declared.inputOf(tick));
    const roots = await this.parts.roots.of(declared.workflow);
    const slotKey = slotKeyOf(this.parts.application, meta.name, slotAt);
    const root = await roots.open({
      ...{ start: meta.start, input, tenant: meta.tenant, slotKey },
      executionId: slot.executionId,
    });
    const { executionId } = root;
    const outcome = await this.parts.store.reserveFire(claim, { slotAt, executionId });
    switch (outcome.kind) {
      case "reserved":
        await this.#queued(evaluation, plan, roots, { root, slotAt });
        return;
      case "already-fired":
        await roots.drop(root);
        await this.#commitFired(evaluation, plan, { slotAt, executionId: outcome.executionId });
        return;
      case "stopped":
        await roots.drop(root);
        // paused or disabled meanwhile: whoever lifts that decides on the slot
        await this.parts.store.commitEvaluation(claim, unchanged(record));
        return;
      case "claim-lost":
      case "reservation-open":
        await roots.drop(root);
    }
  }

  async #queued(
    evaluation: Evaluation,
    plan: SchedulePlan,
    roots: ScheduledRoots,
    { root, slotAt }: { readonly root: OpenedRoot; readonly slotAt: Date },
  ): Promise<void> {
    const outcome = await roots.enqueue(root);
    if (outcome.kind === "queued") {
      await this.#commitFired(evaluation, plan, { slotAt, executionId: outcome.executionId });
      return;
    }
    // the tree was erased under the evaluation: nothing of it will run, and the slot is not tried again
    await this.#commit(evaluation, plan, {
      givenUp: { slotAt, executionId: root.executionId },
      activeExecutionId: undefined,
    });
  }

  async #commitFired(evaluation: Evaluation, plan: SchedulePlan, fire: ReservedFire): Promise<void> {
    const { record, now } = evaluation;
    await this.#commit(evaluation, plan, {
      fired: { ...fire, firedAt: now },
      activeExecutionId: fire.executionId,
      // slots that came due during a lifted pause are still to be passed over: only the reserved one was looked at
      resumed: record.reserved === undefined ? undefined : record.resumed,
    });
  }

  /** The decision written, then told; whether it was: under a lost claim another instance decides. */
  async #commit(
    { claim, record, declared }: Evaluation,
    plan: SchedulePlan,
    settlement: Settlement,
  ): Promise<boolean> {
    const outcome = await this.parts.store.commitEvaluation(claim, {
      nextFireAt: dateOf(plan.nextFireAt),
      lastSlotAt: dateOf(plan.lastSlotAt),
      bufferedSlotAt: dateOf(plan.bufferedSlotAt),
      ...settlement,
    });
    if (outcome !== "committed") return false;
    const { workflow, meta } = declared;
    const report: ScheduleReport = {
      ...{ schedule: meta.name, tenantId: record.tenantId, workflow, start: record.start },
      ...{ fired: settlement.fired, skipped: plan.skipped },
      ...{ dormant: plan.dormant, nextFireAt: dateOf(plan.nextFireAt) },
    };
    reported(this.parts.log, report);
    this.parts.onReport?.(report);
    return true;
  }
}
