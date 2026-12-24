/**
 * #1889: a cancel of an older execution the store keeps no paused run of, for a newer one of its thread waits or waited:
 * `cancelExecution` (an erasure's and an A2A task's cancel) ends it itself, what it paid for undone once, and leaves the
 * newer one; `app.cancel` and `app.stop` by thread end one execution a call, the older one with the second.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionCancelOutcome, executionControlOf } from "../../src/app/execution-control.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { answer, HALVES, looks, pausesOf, recordOf, rowOf, THREAD } from "./fixtures/older-run.js";
import { between, resetBetween, SharedStart, STORES } from "./fixtures/shared-thread.fixture.js";

sqliteFilePerTest();
beforeEach(resetBetween);

const OWNER = { ownerId: THREAD.ownerId };

for (const { half, setup, paid } of HALVES)
  describe.each(STORES)(`#1889: a cancel, the paused run ${half}, $store`, ({ application }) => {
    const test = testWith(application, { instances: 2, storage: "listed" });
    async function begun(apps: readonly TestApp[]) {
      for (const app of apps) await app.ready();
      const [app, other] = apps;
      if (app === undefined || other === undefined) throw new Error("two instances");
      const older = await setup(app, SharedStart);
      const newer = await rowOf(app);
      if (newer === undefined || newer === older) throw new Error("the row is not the newer run's");
      return { app, other, older, newer };
    }
    /** `cancelExecution` of the older run, on the instance that did not start it. */
    async function endsOlder(other: TestApp, older: string): Promise<void> {
      const tree = { tenantId: "default", rootExecutionId: older, threadId: THREAD.threadId };
      const control = definedOf(executionControlOf(other), "the control");

      expect(await control.cancelExecution(tree)).toBe(ExecutionCancelOutcome.Ended);

      expect((await recordOf(other, older))?.status).toBe("cancelled");
      const last = (await pausesOf(other, older)).at(-1);
      expect(last).toMatchObject({ status: "cancelled", resolution: "cancelled" });
      expect(between).toMatchObject({ runs: paid, undone: paid });
      expect(await control.cancelExecution(tree)).toBe(ExecutionCancelOutcome.AlreadyOver);
      expect(between.undone).toBe(paid);
    }

    test("cancelExecution ends it while the newer one waits on", async ({ apps }) => {
      const { other, older, newer } = await begun(apps);

      await endsOlder(other, older);

      expect(await rowOf(other)).toBe(newer);
      expect((await recordOf(other, newer))?.status).toBe("paused");
      expect((await pausesOf(other, newer)).map((pause) => pause.status)).toEqual(["pending"]);
      // and it goes on when its question is answered
      expect(await answer(other, newer)).toMatchObject({ status: "paused", executionId: newer });
      expect(between).toMatchObject({ runs: paid + 1, undone: paid });
    });

    test("cancelExecution ends it when the newer one is over", async ({ apps }) => {
      const { app, other, older, newer } = await begun(apps);
      await app.cancel(THREAD.threadId, OWNER);
      expect((await recordOf(app, newer))?.status).toBe("cancelled");
      expect((await recordOf(app, older))?.status).toBe("paused");

      await endsOlder(other, older);
    });

    for (const [call, status] of [
      ["cancel", "cancelled"],
      ["stop", "stopped"],
    ] as const)
      test(`app.${call} by thread ends the newer one, a second call the older`, async ({
        apps,
        clock,
      }) => {
        const { app, older, newer } = await begun(apps);

        await app[call](THREAD.threadId, OWNER);
        expect((await recordOf(app, newer))?.status).toBe(status);
        expect((await recordOf(app, older))?.status).toBe("paused");
        await app[call](THREAD.threadId, OWNER);
        await looks(clock);

        expect((await recordOf(app, older))?.status).toBe(status);
        expect(between).toMatchObject({ runs: paid, undone: call === "stop" ? 0 : paid });
      });
  });
