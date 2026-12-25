import type { NamedRoot } from "../app/scheduled-root.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ScheduleRecord } from "../infrastructure/schedule.repository.js";
import { durationLabel } from "../units/duration-label.js";
import { hours, minutes } from "../units/index.js";

/** How long a run waits for a worker before the schedule it holds up says so, and how often it says it again. */
const WAITS_AFTER = minutes(5);
const WAITS_AGAIN = hours(1);
/** How often the queue is asked about one run: a buffered slot is looked at all the time. */
const WAITS_LOOK = minutes(1);

/** A run nobody has started yet. */
export interface WaitingRoot {
  readonly threadId: string;
  readonly workflow: string;
  readonly queuedAt: Date;
}

export interface WaitingRunParts {
  readonly roots: { waitingOf(root: NamedRoot): Promise<WaitingRoot | undefined> };
  readonly log: FrameworkLog;
}

/**
 * Tells of a schedule that a run in the queue holds up (#1615): under `Skip` and `BufferOne` no slot starts beside a run that is not
 * over, and one that no worker may start — its build is gone, or its workflow left the application — is never over. Nothing is
 * cancelled by itself: an accepted run is the operator's to give up. Said once for a run, then once an hour while it waits.
 */
export class WaitingRuns {
  readonly #lookAt = new Map<string, { readonly executionId: string; readonly at: number }>();

  constructor(private readonly parts: WaitingRunParts) {}

  /** After a look at a schedule whose active run is not over; `now` by the store's time, as the queue's. It never rejects. */
  async look(
    { schedule, tenantId, activeExecutionId: executionId }: ScheduleRecord,
    now: Date,
  ): Promise<void> {
    if (executionId === undefined) return;
    const last = this.#lookAt.get(schedule);
    if (last?.executionId === executionId && now.getTime() < last.at) return;
    const next = (span: number) =>
      this.#lookAt.set(schedule, { executionId, at: now.getTime() + span });
    next(WAITS_LOOK);
    // the slots are decided on: a queue that does not answer costs this line only, and is asked again
    const run = await this.parts.roots.waitingOf({ tenantId, executionId }).catch(() => undefined);
    if (run === undefined) return;
    const { threadId, workflow, queuedAt } = run;
    const waitedMs = now.getTime() - queuedAt.getTime();
    if (waitedMs < WAITS_AFTER) return;
    next(WAITS_AGAIN);
    const waited = durationLabel(Math.floor(waitedMs / 1000) * 1000);
    this.parts.log.warn(
      "schedule.run-not-started",
      `${schedule}: its run ${executionId} has waited ${waited} for a worker, and no slot starts beside it: start a worker of the build that queued it, with the workflow ${workflow}, or cancel it (its thread is ${threadId})`,
      { tenantId, executionId, attributes: { schedule, threadId, workflow, waitedMs } },
    );
  }
}
