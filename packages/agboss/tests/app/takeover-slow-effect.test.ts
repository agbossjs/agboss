/**
 * #928 with #1878: a fenced effect whose call always runs past the store's `commandTimeout`. Each holder gives the tree up alive. Where the
 * effect's own work used the time up, the takeover counts, and the tree is held at `recovery.maxTakeovers`: whatever that work calls is paid
 * each time. Where the work was short, the store was slow: the takeover is spared, up to ten times that number.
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
import { resetRecovery, seen } from "../infrastructure/fixtures/recovery.workflow.js";
import {
  resetSlow,
  slow,
  SlowEffectApplication,
  SlowEffectWorkflowStart,
} from "./fixtures/slow-effect.application.js";

const two = testWith(SlowEffectApplication, { storage: "listed", instances: 2 });

beforeEach(() => {
  resetRecovery();
  resetSlow();
  resetLogged();
});

const lines = (code: string): number => logged.filter((line) => line.code === code).length;

/** How many holders ran a step, all trees together. */
const holders = (): number => new Set(slow.begun).size;

/** `trees` trees at the step, each under `count` holders one after another. */
async function runUnder(
  count: number,
  apps: readonly TestApp[],
  clock: VirtualClock,
  trees = 1,
): Promise<TestApp> {
  for (const app of apps) await app.ready();
  const [app] = apps;
  if (app === undefined) throw new Error("the test runs no instance");
  for (let tree = 0; tree < trees; tree += 1)
    execute(app, SlowEffectWorkflowStart, { text: `order-${String(tree)}` }).catch(() => undefined);
  for (let holder = 1; holder <= count; holder += 1) {
    await until(() => holders() >= holder * trees, `${String(holder)} holders of each tree`);
    // a second at a time: the work is measured on this clock, and a longer step would make a short work look long
    await passLive(clock, seconds(80), seconds(1));
  }
  return app;
}

const heldReasons = async (app: TestApp): Promise<readonly HoldReason[]> =>
  (await app.listHeld()).items.map(({ reason }) => reason);

describe("#928: a fenced effect that never fits the store's commandTimeout", () => {
  two("is held at the third takeover when its own work takes the time", async ({ apps, clock }) => {
    const app = await runUnder(3, apps, clock);
    await until(async () => (await heldReasons(app)).length > 0, "a held tree");
    await passLive(clock, seconds(180));

    const [held] = (await app.listHeld()).items;
    expect(held?.reason).toBe(HoldReason.TakeoverLimit);
    // it says that the step's own work took that long, and what to do
    expect(held?.detail).toContain(
      "3 of them because the work inside a fenced effect took at least half of the limit of its store call: do its slow calls before the effect",
    );
    expect(holders()).toBe(3);
    expect(lines("execution.takeover-spared")).toBe(0);
    expect(seen.errors).toEqual([]);
  });

  two("explains no takeover of another tree with the same step", async ({ apps, clock }) => {
    const app = await runUnder(3, apps, clock, 2);
    await until(async () => (await heldReasons(app)).length > 1, "both trees held");

    expect(await heldReasons(app)).toEqual([HoldReason.TakeoverLimit, HoldReason.TakeoverLimit]);
    expect(holders()).toBe(6);
    expect(lines("execution.takeover-spared")).toBe(0);
  });

  two(
    "is held at the thirtieth when its work is short and the store is slow",
    { timeout: 120_000 },
    async ({ apps, clock }) => {
      slow.work = seconds(1);
      const app = await runUnder(30, apps, clock);
      await until(async () => (await heldReasons(app)).length > 0, "a held tree");

      expect(await heldReasons(app)).toEqual([HoldReason.TakeoverCeiling]);
      expect(holders()).toBe(30);
      expect(lines("execution.taken-over-again")).toBe(0);
      expect(seen.errors).toEqual([]);
    },
  );
});
