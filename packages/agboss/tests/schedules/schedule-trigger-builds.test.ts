/**
 * #1615 AC4: the first call of an operator's key saved its run and died, and the next build starts another workflow with the
 * schedule. The run is of the workflow it was accepted for: it runs there, and a repeated call neither answers nor touches it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { IdempotencyError } from "../../src/index.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { createTestApp, type TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { logged, resetLogged } from "../helpers/log.js";
import {
  CONTROLLED_IDEMPOTENCY_VARIABLE,
  ticks,
  twoBuilds,
} from "./fixtures/controlled.application.js";
import { pass, resetRuns, runs } from "./fixtures/firing.application.js";

const NAME = "five-schedule";
const KEY = { idempotencyKey: "close-of-january" };
const open: TestEnvironment[] = [];

beforeEach(() => {
  resetRuns();
  resetLogged();
  ticks.length = 0;
  vi.stubEnv(CONTROLLED_IDEMPOTENCY_VARIABLE, "the-operator-key");
});
afterEach(async () => {
  for (const environment of open.splice(0).reverse()) await environment.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function deployed(
  application: Parameters<typeof TestEnvironment.of>[0],
  roles: readonly ExecutionRole[],
) {
  const environment = await TestEnvironment.of(application, {
    storage: "listed",
    instances: roles.map((role) => ({ role })),
  });
  // each build's test ids begin anew, and the two share a database
  for (let used = 0; used < 100 * open.length; used += 1) {
    environment.idGenerator.newExecutionId();
    environment.idGenerator.newThreadId();
  }
  open.push(environment);
  return { apps: roles.map((_, at) => createTestApp(environment, at)), clock: environment.clock };
}

/** The process of the first call dies once the queue has its run: no thread, no record, no answer. */
async function diedAfterTheSave(app: TestApp): Promise<string> {
  const queue = app.resolve(RootExecutionQueueRepository);
  const real = queue.enqueue.bind(queue);
  let id = "";
  vi.spyOn(queue, "enqueue").mockImplementationOnce(async (root) => {
    await real(root);
    id = root.executionId;
    throw new Error("the process is gone");
  });
  await expect(app.triggerScheduleNow(NAME, KEY)).rejects.toThrow("the process is gone");
  return id;
}

async function savedThenDeployed(keepsWorkflow: boolean) {
  const { former, next } = twoBuilds(keepsWorkflow);
  const before = await deployed(former, [ExecutionRole.Ingress, ExecutionRole.Worker]);
  const [first, declaring] = before.apps;
  if (first === undefined || declaring === undefined) throw new Error("two instances");
  await first.ready();
  await declaring.ready();
  await pass(before.clock, seconds(12));
  // no worker of this build is left to run what it queues
  await declaring.close();
  const id = await diedAfterTheSave(first);
  const { apps, clock } = await deployed(next, [ExecutionRole.Ingress, ExecutionRole.Worker]);
  const [asked, worker] = apps;
  if (asked === undefined || worker === undefined) throw new Error("two instances");
  await asked.ready();
  return { id, asked, worker, clock, former };
}

const statusOf = async (app: TestApp, id: string) =>
  (await app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", id))?.status;

describe("#1615 AC4: a key saved by a build whose schedule started another workflow", () => {
  it("is a conflict that writes nothing, and the first run runs on its own workflow", async () => {
    const { id, asked, worker, clock } = await savedThenDeployed(true);

    const refusal = await asked.triggerScheduleNow(NAME, KEY).catch((error: unknown) => error);
    const written = await statusOf(asked, id);
    await worker.ready();
    await pass(clock, seconds(30));

    expect(runs.began.map(({ executionId }) => executionId)).toEqual([id]);
    expect(await statusOf(asked, id)).toBe("answered");
    expect(refusal).toBeInstanceOf(IdempotencyError.KeyConflict);
    expect(written).toBeUndefined();
  });

  it("whose workflow is gone from the next build: the run waits, which the log says, and runs once a build has it again", async () => {
    const { id, asked, worker, clock, former } = await savedThenDeployed(false);

    const refusal = await asked.triggerScheduleNow(NAME, KEY).catch((error: unknown) => error);
    await worker.ready();
    await pass(clock, seconds(30));

    expect(refusal).toBeInstanceOf(IdempotencyError.KeyConflict);
    expect(runs.began).toEqual([]);
    const queue = asked.resolve(RootExecutionQueueRepository);
    expect((await queue.findByTenantIdAndExecutionId("default", id))?.status).toBe("queued");
    const refused = logged.filter(({ code }) => code === "wake.work-refused");
    expect(refused.map(({ executionId }) => executionId)).toEqual([id]);

    const back = await deployed(former, [ExecutionRole.Worker]);
    for (const app of back.apps) await app.ready();
    await pass(back.clock, seconds(30));
    expect(runs.began.map(({ executionId }) => executionId)).toEqual([id]);
  });
});
