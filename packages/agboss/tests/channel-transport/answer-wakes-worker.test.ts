/**
 * #1614: a person pressed a button and `app.enqueueResume` recorded the answer. An instance that runs the background itself
 * continues that execution at once, in process: no time passes on the test's clock, so no sweep looked. On an instance that
 * runs none, the answer waits for a worker's sweep.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionStatus, PauseStatus } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged } from "../helpers/log.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { resetWorld, ReviewStart, STORES, world } from "./fixtures/channel-answers.fixture.js";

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

  const test = testWith(application, {
    storage: "listed",
    instances: [
      { role: ExecutionRole.Api },
      { role: ExecutionRole.Ingress },
      { role: ExecutionRole.Worker },
    ],
  });

  test("recorded by an Ingress instance waits for the sweep of a worker, which ships it once", async ({
    apps,
    clock,
  }) => {
    const [api, ingress, worker] = apps;
    if (api === undefined || ingress === undefined || worker === undefined)
      throw new Error("the test runs three instances");
    // `testWith` gives `instances[i]` to the i-th instance that starts, not to `apps[i]`
    for (const app of apps) await app.ready();
    expect(apps.map((app) => app.role)).toEqual([
      ExecutionRole.Api,
      ExecutionRole.Ingress,
      ExecutionRole.Worker,
    ]);
    const pauseId = await askedOn(api);

    await ingress.enqueueResume({ pauseId, decision: APPROVED }, ANN);

    expect(await statusOf(ingress, pauseId)).toBe(PauseStatus.Resolved);
    expect(world.shipped).toEqual([]);

    await clock.advance(seconds(31));

    await expect.poll(() => world.shipped).toEqual(["o-1"]);
    expect(recoveries()).toEqual([]);
  });
});
