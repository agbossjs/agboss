/**
 * #1878: a takeover that an outage of a store explains is not counted, up to ten times the limit. What explains it is a call the taker
 * itself saw fail, not made for this tree, or the word of the holder that gave the tree up alive.
 */
import { beforeEach, describe, expect } from "vitest";
import { HoldReason } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { logged, resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import {
  ends,
  kill,
  levers,
  resetRecovery,
  seen,
} from "../infrastructure/fixtures/recovery.workflow.js";
import {
  cureAll,
  deadly,
  outage,
  OutageApplication,
  OutageCeilingApplication,
  resetDeadly,
  StepsWorkflowStart,
} from "./fixtures/takeover-limit.workflow.js";
import { demandLooks, FailingDemandApplication } from "./fixtures/failing-demand.workflow.js";

const three = testWith(OutageApplication, { storage: "listed", instances: 3 });
const ceiling = testWith(OutageCeilingApplication, { storage: "listed", instances: 3 });
const failingDemand = testWith(FailingDemandApplication, { storage: "listed", instances: 4 });

beforeEach(() => {
  resetRecovery();
  resetDeadly();
  resetLogged();
  demandLooks.failed = 0;
});

const lines = (code: string): readonly string[] =>
  logged.filter((line) => line.code === code).map((line) => line.message);

const started = (count: number): Promise<void> =>
  until(() => deadly.starts.length >= count, `${String(count)} steps started`);

async function begun(apps: readonly TestApp[]): Promise<TestApp> {
  deadly.steps.add("first");
  for (const app of apps) await app.ready();
  const [app] = apps;
  if (app === undefined) throw new Error("the test runs no instance");
  execute(app, StepsWorkflowStart, { text: "go" }).catch(() => undefined);
  await started(1);
  return app;
}

/** No store answers for 40 s: every lease runs out. Then all is well for as long as a sweep needs. */
async function outageOf(clock: VirtualClock): Promise<void> {
  outage.isDown = true;
  await passLive(clock, seconds(40));
  outage.isDown = false;
  await passLive(clock, seconds(35));
}

describe("#1878: a store that comes and goes", () => {
  three("never has a healthy tree held", async ({ apps, clock }) => {
    const app = await begun(apps);
    for (const times of [2, 3, 4, 5, 6]) {
      await outageOf(clock);
      await started(times);
    }

    expect((await app.listHeld()).items).toEqual([]);
    expect(lines("execution.takeover-spared")).toHaveLength(5);
    expect(lines("execution.takeover-spared").at(-1)).toMatch(
      /5 times in first-action, without finishing a step in between, 5 of them while a store could not be reached/,
    );
    expect(lines("execution.taken-over-again")).toEqual([]);
    cureAll();
    await ends(1);
  });

  ceiling("holds it at ten times the limit all the same", async ({ apps, clock }) => {
    const app = await begun(apps);
    for (const times of [2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      await outageOf(clock);
      await started(times);
    }
    await outageOf(clock);
    await until(async () => (await app.listHeld()).items.length > 0, "a held tree");

    expect((await app.listHeld()).items).toMatchObject([{ reason: HoldReason.TakeoverCeiling }]);
    expect(deadly.starts).toHaveLength(10);
  });
});

/** The last holder of the tree cannot reach the lease store, and it alone. */
const cutOff = (): void => {
  levers.storeDown.clear();
  levers.storeDown.add(seen.leases.at(-1)?.holderInstanceId ?? "");
};

describe("#1878: a holder that alone cannot reach the lease store", () => {
  three(
    "says that it lives, and its takeover is not counted: the taker saw nothing fail",
    async ({ apps, clock }) => {
      const app = await begun(apps);
      for (const times of [2, 3]) {
        cutOff();
        await passLive(clock, seconds(31), seconds(1));
        // it reaches the store again once its lease is over, or it would lose the tree once more if it is the one that takes it back
        levers.storeDown.clear();
        await passLive(clock, seconds(35));
        await started(times);
      }

      expect(lines("execution.takeover-spared")).toHaveLength(2);
      expect(lines("execution.taken-over-again")).toEqual([]);
      expect((await app.listHeld()).items).toEqual([]);
      cureAll();
      await ends(1);
    },
  );

  three(
    "a step that blocks its process past the lease is held after three takeovers, also when a renewal had failed before",
    async ({ apps, clock }) => {
      const app = await begun(apps);
      for (const times of [2, 3, 4]) {
        cutOff();
        await passLive(clock, seconds(9), seconds(1));
        // one jump past the lease's end: nothing of the process ran in between
        await clock.advance(seconds(31));
        levers.storeDown.clear();
        await passLive(clock, seconds(35));
        if (times < 4) await started(times);
      }
      await until(async () => (await app.listHeld()).items.length > 0, "a held tree");

      expect((await app.listHeld()).items).toMatchObject([{ reason: HoldReason.TakeoverLimit }]);
      expect(lines("execution.takeover-spared")).toEqual([]);
      expect(deadly.starts).toHaveLength(3);
    },
  );
});

describe("#1878: a look of the lease store that fails at every sweep", () => {
  failingDemand(
    "spares no takeover: it ends no holder, and the step that kills its process is held at the third",
    async ({ apps, clock }) => {
      const app = await begun(apps);
      for (const times of [2, 3, 4]) {
        const failed = demandLooks.failed;
        kill(seen.leases.at(-1)?.holderInstanceId ?? "");
        await passLive(clock, seconds(31));
        expect(demandLooks.failed).toBeGreaterThan(failed);
        if (times < 4) await started(times);
      }
      const isAlive = (_: TestApp, at: number): boolean =>
        !levers.dead.has(`instance-${String(at + 1)}`);
      const living = apps.find(isAlive) ?? app;
      await until(async () => (await living.listHeld()).items.length > 0, "a held tree");

      expect((await living.listHeld()).items).toMatchObject([{ reason: HoldReason.TakeoverLimit }]);
      expect(lines("execution.takeover-spared")).toEqual([]);
      expect(deadly.starts).toHaveLength(3);
    },
  );
});
