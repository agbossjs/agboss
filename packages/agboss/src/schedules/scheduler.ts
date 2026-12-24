import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type {
  ClaimedSchedule,
  ScheduleBuild,
  ScheduleRepository,
} from "../infrastructure/schedule.repository.js";
import { minutes, seconds, type Milliseconds } from "../units/index.js";

/**
 * The scheduler of one instance (#1615): every few seconds it brings the store's rows in line with its build and evaluates
 * the schedules that are due. Many of them due at one instant are taken a few at a time, the longest due first, by every
 * instance that is up, so neither a project's calendars nor the store see them all at once; what they start waits in the
 * root queue like any other root. It is a loop of its own: a calendar that hangs delays no lease, no pause and no other
 * schedule.
 */

/** How often it looks: what a slot is late by at most when nothing else holds it. */
export const SCHEDULES_EVERY: Milliseconds = seconds(5);
/** How often an instance that declares no schedule looks: only for rows an earlier build left. */
export const NO_SCHEDULES_EVERY: Milliseconds = minutes(1);
/** How many schedules one instance evaluates at once. */
export const SCHEDULES_AT_ONCE = 8;
/** What a claim outlasts the schedule's own `timeout` by: the store's part of an evaluation. */
export const CLAIM_MARGIN: Milliseconds = seconds(15);

export interface SchedulerParts {
  readonly application: string;
  readonly instanceId: string;
  readonly store: Pick<ScheduleRepository, "claimDue">;
  /** The build as registered: nothing is claimed before it is. */
  readonly build: () => ScheduleBuild | undefined;
  /** Each declared schedule's `timeout`, by its name. */
  readonly timeouts: ReadonlyMap<string, Milliseconds>;
  readonly sync: { run(): Promise<void> };
  readonly firing: { evaluate(claimed: ClaimedSchedule): Promise<void> };
  /** The time the slots are told in. */
  readonly clock: Clock;
  /** The time the loop waits on. */
  readonly timer: Clock;
  readonly log: FrameworkLog;
  /** Aborted when the instance stops. */
  readonly stopping: AbortSignal;
}

/** The loop of one instance. */
export interface Scheduler {
  /** Resolves once the loop and every evaluation in flight ended; the parts' `stopping` is aborted by the caller. */
  readonly ended: Promise<void>;
}

class Loop implements Scheduler {
  readonly ended: Promise<void>;
  readonly #running = new Map<string, Promise<void>>();

  constructor(private readonly parts: SchedulerParts) {
    this.ended = this.#run();
  }

  async #run(): Promise<void> {
    const { timer, timeouts, stopping } = this.parts;
    const every = timeouts.size === 0 ? NO_SCHEDULES_EVERY : SCHEDULES_EVERY;
    while (!stopping.aborted) {
      await this.#safely("sync", () => this.parts.sync.run());
      if (timeouts.size > 0) await this.#safely("claim", () => this.#claimed());
      await timer.sleep(every, stopping);
    }
    await Promise.all(this.#running.values());
  }

  async #safely(part: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.parts.log.error(
        "schedule.look-failed",
        `the schedules' ${part} failed: ${String(error)}`,
      );
    }
  }

  /** Claims what is due, never more than it has hands for, until nothing is left; each schedule once in a look. */
  async #claimed(): Promise<void> {
    const { stopping } = this.parts;
    const looked = new Set<string>();
    while (!stopping.aborted) {
      const free = SCHEDULES_AT_ONCE - this.#running.size;
      if (free === 0) {
        await Promise.race(this.#running.values());
        continue;
      }
      const due = await this.#due(free, [...looked, ...this.#running.keys()]);
      if (due.length === 0) return;
      for (const one of due) {
        looked.add(one.record.schedule);
        this.#start(one);
      }
    }
  }

  async #due(limit: number, except: readonly string[]): Promise<readonly ClaimedSchedule[]> {
    const { store, application, instanceId, clock, timeouts, build } = this.parts;
    const own = build();
    if (own === undefined) return [];
    const now = clock.now();
    return store.claimDue(application, {
      ...{ instanceId, build: own, now, limit, except },
      until: (schedule) => new Date(now.getTime() + (timeouts.get(schedule) ?? 0) + CLAIM_MARGIN),
    });
  }

  #start(claimed: ClaimedSchedule): void {
    const { schedule } = claimed.record;
    const work = this.parts.firing.evaluate(claimed).finally(() => {
      this.#running.delete(schedule);
    });
    this.#running.set(schedule, work);
  }
}

/** Starts the loop: a look now, then one every few seconds until `stopping`. */
export const startScheduler = (parts: SchedulerParts): Scheduler => new Loop(parts);
