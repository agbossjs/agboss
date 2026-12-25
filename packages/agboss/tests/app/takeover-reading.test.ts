/**
 * #1878: a process that dies while it reads the tree it took over — a checkpoint too large for its memory, a codec that takes it down — is a
 * takeover like any other. The count needs that very read, so each take writes down that it is about to read, before anything is read.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  ExecutionError,
  ExecutionRecordRepository,
  ExecutionRecordStatus,
  HoldReason,
} from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import {
  ends,
  kill,
  levers,
  resetRecovery,
  seen,
} from "../infrastructure/fixtures/recovery.workflow.js";
import {
  DeadlyChildApplication,
  DeadlyPayloadApplication,
} from "./fixtures/deadly-payload.workflow.js";
import {
  cureAll,
  deadly,
  resetDeadly,
  StepsWorkflowStart,
  WaitingWorkflowStart,
} from "./fixtures/takeover-limit.workflow.js";

const five = testWith(DeadlyPayloadApplication, { storage: "listed", instances: 5 });
const child = testWith(DeadlyChildApplication, { storage: "listed", instances: 5 });
/** Compressed only when it shrinks. */
const LONG = { text: "go ".repeat(500) };

beforeEach(() => {
  resetRecovery();
  resetDeadly();
  resetLogged();
});

const instance = (apps: readonly TestApp[], index: number): TestApp => {
  const found = apps[index];
  if (found === undefined) throw new Error(`the test runs no instance ${String(index)}`);
  return found;
};

const times = (what: string): number => deadly.starts.filter((start) => start === what).length;
const untilStarted = (what: string, count: number): Promise<void> =>
  until(() => times(what) >= count, `${what} ${String(count)} times`);

const alive = (apps: readonly TestApp[]): TestApp =>
  instance(
    apps,
    apps.findIndex((_, at) => !levers.dead.has(`instance-${String(at + 1)}`)),
  );

const untilHeld = (app: TestApp): Promise<void> =>
  until(async () => (await app.listHeld()).items.length > 0, "a held tree");

/** The instance that took a lease last dies, its lease runs out, and a sweep looks. */
async function crash(clock: VirtualClock): Promise<void> {
  kill(String(seen.leases.at(-1)?.holderInstanceId));
  await passLive(clock, seconds(62));
}

describe("#1878: a checkpoint that takes down whoever reads it", () => {
  five(
    "has its tree held before it is read once more, and a lift reads it again",
    async ({ apps, clock }) => {
      deadly.steps.add("first");
      for (const app of apps) await app.ready();
      execute(instance(apps, 0), StepsWorkflowStart, LONG).catch(() => undefined);
      await untilStarted("first", 1);
      deadly.steps.add("open");
      await crash(clock);
      await untilStarted("open", 1);
      await crash(clock);
      await untilStarted("open", 2);
      await crash(clock);
      const app = alive(apps);
      await untilHeld(app);
      await passLive(clock, seconds(120));

      const [held] = (await app.listHeld()).items;
      expect(held).toMatchObject({
        reason: HoldReason.TakeoverLimit,
        detail: expect.stringMatching(
          /lost its process 3 times, the last 2 while its checkpoint or its payload was read$/,
        ),
      });
      // nobody read it again: neither the sweeps nor the hold itself
      expect(times("open")).toBe(2);
      expect(seen.errors).toEqual([]);

      deadly.steps.clear();
      await app.liftHold({ executionId: held?.executionId ?? "" });
      await passLive(clock, seconds(62));
      await ends(1);
      expect((await app.listHeld()).items).toEqual([]);
      expect(times("first")).toBe(2);
      cureAll();
    },
  );
});

const THREAD = { threadId: "deadly-1" };

const recordOf = (app: TestApp) =>
  app
    .resolve(ExecutionRecordRepository)
    .lastTurns("default", THREAD.threadId, 1)
    .then(([record]) => record);

/** Two processes died as they opened the checkpoint, the first in its step. */
async function readToDeath(apps: readonly TestApp[], clock: VirtualClock): Promise<void> {
  deadly.steps.add("first");
  for (const app of apps) await app.ready();
  execute(instance(apps, 0), StepsWorkflowStart, LONG, THREAD).catch(() => undefined);
  await untilStarted("first", 1);
  deadly.steps.add("open");
  await crash(clock);
  await untilStarted("open", 1);
  await crash(clock);
  await untilStarted("open", 2);
}

describe("#1878: the end of a tree nobody can read", () => {
  five("a stop ends it and opens nothing", async ({ apps, clock }) => {
    await readToDeath(apps, clock);
    await crash(clock);
    const app = alive(apps);
    await untilHeld(app);

    void app.stop(THREAD.threadId);
    await until(
      async () => (await recordOf(app))?.status === ExecutionRecordStatus.Stopped,
      "the stopped record",
    );
    await passLive(clock, seconds(120));

    expect(times("open")).toBe(2);
    expect((await app.listHeld()).items).toEqual([]);
    cureAll();
  });

  five("a stop asked while its readers die ends it at the limit", async ({ apps, clock }) => {
    await readToDeath(apps, clock);
    void alive(apps).stop(THREAD.threadId);
    await crash(clock);
    const app = alive(apps);
    await until(
      async () => (await recordOf(app))?.status === ExecutionRecordStatus.Stopped,
      "the stopped record",
    );
    await passLive(clock, seconds(120));

    expect(times("open")).toBe(2);
    cureAll();
  });

  five(
    "a cancel is refused before anything is read, and it stays held",
    async ({ apps, clock }) => {
      await readToDeath(apps, clock);
      await crash(clock);
      const app = alive(apps);
      await untilHeld(app);

      await expect(app.cancel(THREAD.threadId)).rejects.toBeInstanceOf(
        ExecutionError.HoldUndoBlocked,
      );
      await passLive(clock, seconds(120));

      expect(times("open")).toBe(2);
      expect((await app.listHeld()).items).toHaveLength(1);
      cureAll();
    },
  );
});

/** The worker of the child dies, and its lease runs out. */
async function childDies(clock: VirtualClock, child: string): Promise<void> {
  const lease = seen.leases.findLast((one) => one.rootExecutionId === child);
  kill(String(lease?.holderInstanceId));
  await passLive(clock, seconds(62));
}

describe("#1878: a child whose payload takes down the worker that opens it", () => {
  child("has its tree held, its payload closed until the lift", async ({ apps, clock }) => {
    deadly.steps.add("first");
    for (const app of apps) await app.ready();
    execute(instance(apps, 0), WaitingWorkflowStart, LONG).catch(() => undefined);
    await untilStarted("first", 1);
    const executionId = seen.leases.at(-1)?.rootExecutionId ?? "";
    deadly.steps.add("open child");
    await childDies(clock, executionId);
    await untilStarted("open child", 1);
    await childDies(clock, executionId);
    await untilStarted("open child", 2);
    await childDies(clock, executionId);
    const app = alive(apps);
    await untilHeld(app);
    await passLive(clock, seconds(120));

    const [held] = (await app.listHeld()).items;
    expect(held).toMatchObject({
      reason: HoldReason.TakeoverLimit,
      detail: `execution ${executionId} lost its process 3 times, the last 2 while its checkpoint or its payload was read`,
    });
    expect(held?.executionId).not.toBe(executionId);
    expect(times("open child")).toBe(2);
    expect(times("first")).toBe(1);

    deadly.steps.clear();
    await app.liftHold({ executionId: held?.executionId ?? "" });
    await passLive(clock, seconds(62));
    await ends(2);
    expect(seen.errors).toEqual([]);
    cureAll();
  });
});
