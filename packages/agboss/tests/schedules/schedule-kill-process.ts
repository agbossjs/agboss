/**
 * #1615: one real application process over a SQLite file, driven by `schedule-kill.test.ts`:
 * `node --import tsx schedule-kill-process.ts <moment> <nth>`. It fires the schedule until the moment comes for the nth time,
 * and there it kills itself with SIGKILL, as the machine would: no handler runs, no answer is written.
 */
import { createAppWith } from "../../src/application/create-app.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { report } from "../helpers/child-channel.js";
import { KilledApplication } from "./fixtures/killed.application.js";

const [moment = "never", nth = "1"] = process.argv.slice(2);
let left = Number(nth);

/** Dies when `when` is the process's moment and has come as often as it was told. */
function passes(when: string): void {
  if (when !== moment) return;
  left -= 1;
  if (left === 0) process.kill(process.pid, "SIGKILL");
}

const app = await createAppWith(KilledApplication, {
  registersBuild: true,
  processEnv: process.env,
});

type AnyCall = (...args: unknown[]) => Promise<unknown>;

/** The moments right before a store call and right after it. */
function watched(store: object, op: string): void {
  const real = (Reflect.get(store, op) as AnyCall).bind(store);
  Reflect.set(store, op, async (...args: unknown[]) => {
    passes(`before-${op}`);
    const answer = await real(...args);
    passes(`after-${op}`);
    return answer;
  });
}

const schedules = app.resolve(ScheduleRepository);
watched(schedules, "reserveFire");
watched(schedules, "commitEvaluation");
watched(app.resolve(RootExecutionQueueRepository), "enqueue");
await report("ready");
