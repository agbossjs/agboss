import { appendFileSync } from "node:fs";
import { Application } from "../../../src/application/application.js";
import { Injectable } from "../../../src/components/decorators.js";
import { WorkflowFinishTextDto } from "../../../src/dto/index.js";
import {
  Action,
  Clock,
  ExecutionContext,
  Schedule,
  ScheduleOverlapPolicy,
  ScheduleTickDto,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { days, minutes, ms, seconds, type Milliseconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/**
 * #1615 — the application of the processes that are killed in the middle of a fire (`schedule-kill.test.ts`): a slot every ten
 * seconds, told by a clock that runs twenty times as fast, and an action that writes each run into a file.
 */

export const SPEED = 20;
export const KILLED_SLOTS = seconds(10);
export const KILLED = { application: "killed-application", schedule: "killed-schedule" };

/** Real time, `SPEED` times as fast from an origin every process shares. */
@Injectable({ injectAs: Clock })
export class FastClock extends Clock {
  readonly #origin = Number(process.env.SCHEDULE_KILL_ORIGIN);

  now(): Date {
    return new Date(this.#origin + (Date.now() - this.#origin) * SPEED);
  }

  sleep(delay: Milliseconds, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted === true) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, ms(delay / SPEED));
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  override monotonicNow(): number {
    return performance.now() * SPEED;
  }
}

@WorkflowStart({ name: "killed-workflow-start", description: "A slot", input: ScheduleTickDto })
export class KilledStart {}

@Action({
  name: "killed-action",
  description: "Writes the slot and its execution down",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  timeout: minutes(5),
  input: { tick: ScheduleTickDto },
  output: WorkflowFinishTextDto,
  deps: [ExecutionContext],
})
export class KilledAction {
  constructor(private readonly context: ExecutionContext) {}

  execute({ tick }: { readonly tick: Tracked<ScheduleTickDto> }): { readonly text: string } {
    const line = `${tick.scheduledFor} ${this.context.executionId}\n`;
    appendFileSync(process.env.SCHEDULE_KILL_RUNS ?? "", line);
    return { text: tick.scheduledFor };
  }
}

@WorkflowFinish({
  name: "killed-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
export class KilledFinish {}

@Workflow({
  name: "killed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(KilledStart).toAction(KilledAction).toFinish(KilledFinish)],
})
export class KilledWorkflow {}

@Schedule({
  name: KILLED.schedule,
  every: KILLED_SLOTS,
  start: KilledStart,
  overlapPolicy: ScheduleOverlapPolicy.AllowParallel,
  timeout: seconds(2),
})
export class KilledSchedule {}

@Application({
  name: KILLED.application,
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [KilledWorkflow],
  schedules: [KilledSchedule],
  providers: [FastClock],
  budgets: TEST_BUDGETS,
})
export class KilledApplication {}
