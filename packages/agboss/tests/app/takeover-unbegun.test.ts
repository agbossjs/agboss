/**
 * #1878: a root of the durable queue whose worker dies before the first checkpoint is started by a claim each time, never recovered: its
 * takeovers count all the same. Once held no sweep and no claim starts it, and it is never failed; a lift puts it back in the queue.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  ExecutionRecordStatus,
  HoldReason,
  RootExecutionQueueRepository,
} from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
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
  DeadlyStartApplication,
  resetDeadly,
  StepsWorkflowStart,
} from "./fixtures/takeover-limit.workflow.js";

const five = testWith(DeadlyStartApplication, { storage: "listed", instances: 5 });

beforeEach(() => {
  resetRecovery();
  resetDeadly();
  resetLogged();
});

const started = (count: number): Promise<void> =>
  until(() => deadly.starts.length >= count, `${String(count)} starts`);

/** The worker that took the root last dies; its lease runs out, and a sweep looks. */
async function crash(clock: VirtualClock): Promise<void> {
  const holder = seen.leases.at(-1)?.holderInstanceId;
  if (holder === undefined) throw new Error("no instance holds a lease");
  kill(holder);
  await passLive(clock, seconds(62));
}

const alive = (apps: readonly TestApp[]): TestApp => {
  const app = apps.find((_, at) => !levers.dead.has(`instance-${String(at + 1)}`));
  if (app === undefined) throw new Error("no instance is alive");
  return app;
};

describe("#1878: a root whose workers die before its first checkpoint", () => {
  five(
    "is held at the third takeover, and starts once more after the lift",
    async ({ apps, clock }) => {
      deadly.steps.add("start");
      for (const app of apps) await app.ready();
      const [first] = apps;
      if (first === undefined) throw new Error("the test runs no instance");
      const { executionId } = await first.enqueue(StepsWorkflowStart, { text: "go" } as never);
      for (const times of [1, 2, 3]) {
        await started(times);
        await crash(clock);
      }
      const app = alive(apps);
      await until(async () => (await app.listHeld()).items.length > 0, "a held tree");
      await passLive(clock, seconds(120));

      expect((await app.listHeld()).items).toMatchObject([
        { executionId, reason: HoldReason.TakeoverLimit },
      ]);
      expect(deadly.starts).toEqual(["start", "start", "start"]);
      expect(
        logged.findLast((line) => line.code === "execution.taken-over-again")?.message,
      ).toMatch(/lost its process 3 times before its first step/);
      const row = () =>
        app
          .resolve(RootExecutionQueueRepository)
          .findByTenantIdAndExecutionId("default", executionId);
      expect((await row())?.status).toBe(ExecutionRecordStatus.Running);

      deadly.steps.clear();
      await app.liftHold({ executionId });
      await passLive(clock, seconds(62));
      await ends(1);
      expect(seen.ends).toHaveLength(1);
      expect(seen.errors).toEqual([]);
      expect(deadly.starts).toEqual(["start", "start", "start", "first", "second"]);
      await until(
        async () => (await row())?.status === ExecutionRecordStatus.Answered,
        "the row ended",
      );
      cureAll();
    },
  );
});
