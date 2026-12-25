/** Two executions that wait on one thread, the older one with no paused run in the store (#1889), and what a test reads of them. */
import type { ExecutionOutput } from "../../../src/app/types.js";
import type { Class } from "../../../src/components/injection.js";
import { ExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import {
  PausedExecutionRepository,
  PauseStatus,
  type PauseRecord,
} from "../../../src/infrastructure/paused-execution.repository.js";
import type { VirtualClock } from "../../../src/testing/clock.js";
import type { TestApp } from "../../../src/testing/test-app.js";
import { seconds } from "../../../src/units/index.js";
import { until } from "../../channels/fixtures/pause-scripts.js";
import { execute } from "../../helpers/flow.js";
import { passLive } from "../../helpers/live-time.js";
import { between } from "./shared-thread.fixture.js";

export const THREAD = { threadId: "shared-1", ownerId: "owner-1" };
export const DESK = { actor: { id: "desk" } };
export type Start = Class;

export const pausesOf = (app: TestApp, id: string): Promise<readonly PauseRecord[]> =>
  app.resolve(PausedExecutionRepository).findAllByTenantIdAndRootExecutionId("default", id);
export const recordOf = (
  app: TestApp,
  id: string,
): ReturnType<ExecutionRecordRepository["findByTenantIdAndRunId"]> =>
  app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", id);
export async function openPauseOf(app: TestApp, id: string): Promise<string> {
  const open = (await pausesOf(app, id)).find((pause) => pause.status === PauseStatus.Pending);
  if (open === undefined) throw new Error(`execution ${id} waits at nothing`);
  return open.pauseId;
}
export const answer = async (app: TestApp, id: string): Promise<ExecutionOutput> =>
  app.resume({ pauseId: await openPauseOf(app, id), decision: { text: "yes" } }, DESK);
export const looks = async (clock: VirtualClock): Promise<void> => {
  for (let one = 0; one < 4; one += 1) await passLive(clock, seconds(31));
};
export const rowOf = async (app: TestApp): Promise<string | undefined> =>
  (
    await app
      .resolve(PausedExecutionRepository)
      .findByTenantIdAndThreadId("default", THREAD.threadId)
  )?.run.runId;

/** The older run waits at its first question; the newer run's rest replaced its paused run. */
async function replaced(app: TestApp, start: Start): Promise<string> {
  const older = await execute(app, start, { text: "older" }, THREAD);
  await execute(app, start, { text: "newer" }, THREAD);
  return older.executionId;
}
/** The older run waits at its second question; its paused run was refused, for the newer one waits. */
async function overtaken(app: TestApp, start: Start): Promise<string> {
  const older = await execute(app, start, { text: "older" }, THREAD);
  let open = (): void => undefined;
  between.gate = new Promise((resolve) => {
    open = resolve;
  });
  const moving = answer(app, older.executionId);
  await until(() => between.runs === 1);
  await execute(app, start, { text: "newer" }, THREAD);
  open();
  await moving;
  return older.executionId;
}

export const HALVES = [
  { half: "replaced", setup: replaced, paid: 0 },
  { half: "refused", setup: overtaken, paid: 1 },
] as const;
