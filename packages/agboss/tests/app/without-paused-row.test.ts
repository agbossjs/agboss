/**
 * #1889: two executions of one thread wait at once and the store keeps one paused run for the thread, the newer one's.
 * The older one has none: it goes on from its root's record and its checkpoint — `app.resume` continues it at once, its
 * deadline ends it — as it does with one. Both ways it loses its paused run: the newer run's rest replaces it, or its own
 * later rest is refused because the newer run waits.
 */
import { beforeEach, describe, expect } from "vitest";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours } from "../../src/units/index.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  answer,
  DESK,
  HALVES,
  looks,
  openPauseOf,
  pausesOf,
  recordOf,
  rowOf,
  type Start,
} from "./fixtures/older-run.js";
import {
  between,
  resetBetween,
  RoutedStart,
  SharedStart,
  STORES,
} from "./fixtures/shared-thread.fixture.js";

sqliteFilePerTest();
beforeEach(resetBetween);

for (const { half, setup, paid } of HALVES)
  describe.each(STORES)(`#1889: a paused run that was ${half}, $store`, ({ application }) => {
    const test = testWith(application, { instances: 2, storage: "listed" });
    async function begun(apps: readonly TestApp[], start: Start = SharedStart) {
      for (const app of apps) await app.ready();
      const [app, other] = apps;
      if (app === undefined || other === undefined) throw new Error("two instances");
      const older = await setup(app, start);
      expect(await rowOf(app)).not.toBe(older);
      expect(between.runs).toBe(paid);
      return { app, other, older };
    }

    test("app.resume continues it at once, up to its finish; the paid step runs once", async ({
      apps,
    }) => {
      const { app, older } = await begun(apps);

      if (paid === 0) {
        const rested = await answer(app, older);
        expect(rested).toMatchObject({ status: "paused", executionId: older });
        expect(rested.pending.map((pause) => pause.target)).toEqual(["second-external-task"]);
        // a delegate's pause: its id is the right to answer it, only its channel has it
        expect(rested.pending[0]?.pauseId).toBeUndefined();
      }
      const done = await answer(app, older);

      expect(done).toMatchObject({
        status: "finished",
        executionId: older,
        output: { text: "yes" },
      });
      expect((await recordOf(app, older))?.status).toBe("answered");
      expect((await pausesOf(app, older)).map((pause) => pause.status)).toEqual(["taken", "taken"]);
      expect(between.runs).toBe(1);
    });

    test("two resumes and the sweep race: one answer wins, each call says where the run is, the paid step runs once", async ({
      apps,
      clock,
    }) => {
      const { app, other, older } = await begun(apps);
      const pauseId = await openPauseOf(app, older);
      const give = (on: TestApp, text: string) => on.resume({ pauseId, decision: { text } }, DESK);

      const [first, second] = await Promise.allSettled([
        give(app, "first"),
        give(other, "second"),
        looks(clock),
      ]);

      const told = [first, second];
      expect(told.filter((one) => one.status === "fulfilled")).toHaveLength(1);
      expect(told.find((one) => one.status === "rejected")?.reason).toMatchObject({
        code: "pause.closed",
      });
      const won = told.find((one) => one.status === "fulfilled")?.value;
      expect(won).toMatchObject({ status: paid === 0 ? "paused" : "finished", executionId: older });
      expect(between.runs).toBe(1);
    });

    test("its deadline ends it: the question expired, the run failed, what it paid for undone once", async ({
      apps,
      clock,
    }) => {
      const { app, older } = await begun(apps);

      await clock.advance(hours(25));
      await looks(clock);

      expect((await recordOf(app, older))?.status).toBe("failed");
      const last = (await pausesOf(app, older)).at(-1);
      expect(last).toMatchObject({ status: "cancelled", resolution: "expired" });
      expect(between).toMatchObject({ runs: paid, undone: paid });
    });

    test("its deadline takes the way out the flow gives it", async ({ apps, clock }) => {
      const { app, older } = await begun(apps, RoutedStart);

      await clock.advance(hours(25));
      await looks(clock);

      const record = await recordOf(app, older);
      expect(record?.status).toBe("answered");
      expect(record?.replyWith).toContain("unanswered-workflow-finish");
      expect(between).toMatchObject({ runs: paid, undone: paid });
    });

    test("its target decides at the deadline: the run goes on with that answer", async ({
      apps,
      clock,
    }) => {
      const { app, older } = await begun(apps);
      between.isDecidedOnExpiry = true;

      await clock.advance(hours(25));
      await looks(clock);

      const target = paid === 0 ? "first-external-task" : "second-external-task";
      const decided = (await pausesOf(app, older)).find((pause) => pause.target === target);
      expect(decided).toMatchObject({ status: "taken", resolution: "decided-on-expiry" });
      expect((await recordOf(app, older))?.status).toBe(paid === 0 ? "paused" : "answered");
      // the newer run passed its own deadline the same way: each paid once
      expect([...between.paidFor].sort()).toEqual(["newer", "older"]);
      expect(between.undone).toBe(0);
    });
  });
