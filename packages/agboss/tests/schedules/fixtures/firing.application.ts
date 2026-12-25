import { Application } from "../../../src/application/application.js";
import type { Class } from "../../../src/components/injection.js";
import { WorkflowFinishTextDto } from "../../../src/dto/index.js";
import {
  Action,
  Clock,
  ExecutionContext,
  Schedule,
  ScheduleTickDto,
  SqliteDriver,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ScheduleOptions,
  type Tracked,
} from "../../../src/index.js";
import { DatabaseStorage } from "../../../src/storage/index.js";
import { SCHEDULES_EVERY } from "../../../src/schedules/scheduler.js";
import type { VirtualClock } from "../../../src/testing/clock.js";
import { days, hours, minutes, ms, type Milliseconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { turns } from "../../app/support/root-queue-search-stores.js";
import { onStart } from "../../helpers/flow.js";

/** #1615 — an application whose one workflow is started by schedules, and what its runs did. */

export interface ScheduledRun {
  readonly schedule: string;
  readonly slot: string;
  readonly executionId: string;
  readonly from: number;
  to?: number;
}

/**
 * Every run the action began, in order; `worksFor` = how long each one takes on the test's clock. `clock` stamps them all: runs of
 * instances whose own clocks are apart are compared on one.
 */
export const runs = {
  began: [] as ScheduledRun[],
  worksFor: 0 as Milliseconds | 0,
  clock: undefined as Clock | undefined,
};

export function resetRuns(): void {
  runs.began = [];
  runs.worksFor = 0;
  runs.clock = undefined;
}

/** Turns of the event loop a whole fire and the run after it take on SQLite, whose calls wait for one another. */
const TURNS = 60;

/**
 * Time passes in the scheduler's own steps, the work of each step done before the next: one `advance` over a long time is a
 * process that was frozen for that long. Rejects once `signal` is aborted: vitest abandons a test at its limit, it does not stop it.
 */
export async function pass(
  clock: VirtualClock,
  duration: Milliseconds | number,
  signal?: AbortSignal,
): Promise<void> {
  for (let left = duration; left > 0; left -= SCHEDULES_EVERY) {
    signal?.throwIfAborted();
    await clock.advance(ms(Math.min(left, SCHEDULES_EVERY)));
    await turns(TURNS);
  }
}

/** The runs under way end: nothing holds an instance's close up. */
export async function ended(clock: VirtualClock): Promise<void> {
  runs.worksFor = 0;
  await clock.advance(hours(1));
  await turns(TURNS);
}

/** The slots that ran, in the order they began. */
export const ranSlots = (): readonly string[] => runs.began.map(({ slot }) => slot);

@Action({
  name: "digest-action",
  description: "Writes the digest of one slot",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  timeout: hours(12),
  input: { tick: ScheduleTickDto },
  output: WorkflowFinishTextDto,
  deps: [Clock, ExecutionContext],
})
export class DigestAction {
  constructor(
    private readonly clock: Clock,
    private readonly context: ExecutionContext,
  ) {}

  async execute({
    tick,
  }: {
    readonly tick: Tracked<ScheduleTickDto>;
  }): Promise<{ readonly text: string }> {
    const stamps = runs.clock ?? this.clock;
    const run: ScheduledRun = {
      ...{ schedule: tick.scheduleName, slot: tick.scheduledFor },
      ...{ executionId: this.context.executionId, from: stamps.now().getTime() },
    };
    runs.began.push(run);
    if (runs.worksFor > 0)
      await this.clock.sleep(runs.worksFor as Milliseconds, this.context.signal);
    run.to = stamps.now().getTime();
    return { text: tick.scheduledFor };
  }
}

@WorkflowStart({
  name: "slot-workflow-start",
  description: "The slot to write about",
  input: ScheduleTickDto,
})
export class SlotStart {}

@WorkflowFinish({
  name: "slot-workflow-finish",
  description: "The digest",
  output: WorkflowFinishTextDto,
})
export class SlotFinish {}

@Workflow({
  name: "slot-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(SlotStart).toAction(DigestAction).toFinish(SlotFinish)],
})
export class SlotWorkflow {}

/** The schedule every test starts from: a slot every five minutes. */
export const EVERY_FIVE: ScheduleOptions<typeof SlotStart> = {
  name: "five-schedule",
  every: minutes(5),
  start: SlotStart,
};

/** A schedule of the options, on an empty class. */
export function scheduleWith(options: Partial<ScheduleOptions<typeof SlotStart>> = {}): Class {
  @Schedule({ ...EVERY_FIVE, ...options } as ScheduleOptions<typeof SlotStart>)
  class TestedSchedule {}
  return TestedSchedule;
}

/** The application with these schedules, on the in-memory stores or on a SQLite file of its own. */
export function scheduledApplication(
  on: "memory" | "sqlite",
  schedules: readonly Class[],
  providers: readonly Class[] = [],
  budgets: readonly Class[] = TEST_BUDGETS,
  workflows: readonly Class[] = [SlotWorkflow],
): Class {
  @DatabaseStorage({
    driver: SqliteDriver.inMemory(),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
  })
  class ScheduledStorage {}

  @Application({
    name: "scheduled-application",
    version: "1.0.0",
    workflows,
    schedules,
    providers,
    budgets,
    ...(on === "sqlite" ? { storage: ScheduledStorage } : {}),
  })
  class ScheduledApplication {}
  return ScheduledApplication;
}
