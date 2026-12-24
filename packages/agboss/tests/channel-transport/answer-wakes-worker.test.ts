/**
 * #1614: a person pressed a button and `app.enqueueResume` recorded the answer. An instance that runs the background itself
 * continues that execution at once, in process: no time passes on the test's clock, so no sweep looked. On an instance that
 * runs none, the store tells the workers (`watchAnswered`), or the answer waits for a worker's sweep.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionStatus, PauseStatus } from "../../src/index.js";
import { WAKE_SPREAD } from "../../src/infrastructure/root-wakes.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged } from "../helpers/log.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  resetWorld,
  ReviewMemoryApplication,
  ReviewSqliteApplication,
  ReviewStart,
  STORES,
  world,
} from "./fixtures/channel-answers.fixture.js";

sqliteFilePerTest();
beforeEach(resetWorld);

const APPROVED = { approved: true };
const ANN = { actor: { id: "U-ANN" } };

async function askedOn(app: TestApp): Promise<string> {
  const paused = await execute(app, ReviewStart, { orderId: "o-1" }, { threadId: "review-1" });
  expect(paused.status).toBe(ExecutionStatus.Paused);
  return world.sent.at(-1)?.pauseId ?? "";
}

/** The recoveries the log warned of: an answer somebody gave is none. */
const recoveries = () => logged.filter(({ code }) => code === "execution.recovered");

const statusOf = async (app: TestApp, pauseId: string) =>
  (await app.resolve(PausedExecutionRepository).findByTenantIdAndPauseId("default", pauseId))
    ?.status;

describe.each(STORES)("a recorded answer on the $store store", ({ application }) => {
  describe.each([ExecutionRole.All, ExecutionRole.Worker])("recorded by a %s instance", (role) => {
    const test = testWith(application, { storage: "listed", instances: [{ role }] });

    test("is continued at once by the same instance, before any sweep", async ({ app, clock }) => {
      const pauseId = await askedOn(app);
      const before = clock.now();

      const recorded = await app.enqueueResume({ pauseId, decision: APPROVED }, ANN);

      expect(recorded.status).toBe("recorded");
      await expect.poll(() => world.shipped).toEqual(["o-1"]);
      await expect.poll(() => statusOf(app, pauseId)).toBe(PauseStatus.Taken);
      expect(clock.now()).toEqual(before);
      expect(recoveries()).toEqual([]);
    });
  });
});

/** A front that takes the click, an API pod, and a pool of two workers. */
const SPLIT = [
  { role: ExecutionRole.Api },
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Worker },
  { role: ExecutionRole.Worker },
];

/** The four, started in the order listed: `testWith` gives `instances[i]` to the i-th instance that starts, not to `apps[i]`. */
const startedOf = async (apps: readonly TestApp[]) => {
  const [api, ingress, worker, other] = apps;
  if (api === undefined || ingress === undefined || worker === undefined || other === undefined)
    throw new Error("the test runs four instances");
  for (const app of apps) await app.ready();
  expect(apps.map((app) => app.role)).toEqual(SPLIT.map(({ role }) => role));
  return { api, ingress, worker, other };
};

describe("a store that tells the workers of an answer (in memory)", () => {
  const test = testWith(ReviewMemoryApplication, { instances: SPLIT });

  test("an answer an Ingress instance recorded is continued once, by a worker, within its random moment", async ({
    apps,
    clock,
  }) => {
    const { api, ingress } = await startedOf(apps);
    const pauseId = await askedOn(api);
    const before = clock.now();

    await ingress.enqueueResume({ pauseId, decision: APPROVED }, ANN);

    await clock.advance(WAKE_SPREAD);
    await expect.poll(() => world.shipped).toEqual(["o-1"]);
    await expect.poll(() => statusOf(ingress, pauseId)).toBe(PauseStatus.Taken);
    expect(clock.now().getTime() - before.getTime()).toBe(WAKE_SPREAD);
    // the second look of the worker that lost the lease, and a sweep of both
    await clock.advance(seconds(31));
    expect(world.shipped).toEqual(["o-1"]);
    expect(recoveries()).toEqual([]);
  });

  test("an answer app.resume continues itself is told to no worker", async ({ apps }) => {
    const { api, worker } = await startedOf(apps);
    const pauseId = await askedOn(api);
    const told: unknown[] = [];
    const watch = await worker.resolve(PausedExecutionRepository).watchAnswered?.((root) => {
      told.push(root);
    });
    expect(watch).toBeDefined();

    const resumed = await api.resume({ pauseId, decision: APPROVED }, ANN);

    expect(resumed.status).toBe(ExecutionStatus.Finished);
    expect(world.shipped).toEqual(["o-1"]);
    expect(told).toEqual([]);
    await watch?.close();
  });

  test("a worker that is stopping leaves the answer to the other one", async ({ apps, clock }) => {
    const { api, ingress, worker } = await startedOf(apps);
    const pauseId = await askedOn(api);

    const closed = worker.close();
    await ingress.enqueueResume({ pauseId, decision: APPROVED }, ANN);

    await clock.advance(WAKE_SPREAD);
    await expect.poll(() => world.shipped).toEqual(["o-1"]);
    await closed;
    expect(world.shipped).toEqual(["o-1"]);
  });
});

describe("a store with no such signal (SQLite)", () => {
  const test = testWith(ReviewSqliteApplication, { storage: "listed", instances: SPLIT });

  test("an answer an Ingress instance recorded waits for the sweep of a worker, which ships it once", async ({
    apps,
    clock,
  }) => {
    const { api, ingress } = await startedOf(apps);
    const pauseId = await askedOn(api);

    await ingress.enqueueResume({ pauseId, decision: APPROVED }, ANN);

    expect(await statusOf(ingress, pauseId)).toBe(PauseStatus.Resolved);
    expect(world.shipped).toEqual([]);

    await clock.advance(seconds(31));

    await expect.poll(() => world.shipped).toEqual(["o-1"]);
    expect(recoveries()).toEqual([]);
  });
});
