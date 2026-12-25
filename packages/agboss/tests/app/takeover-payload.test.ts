/**
 * #1895: a worker that dies while it opens the payload of a queued root (a codec, the validation of the input) holds the lease of its tree
 * already, so its death is a takeover like any other: at the limit the root is held, and its payload stays closed until the lift.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  ExecutionRecordStatus,
  HoldReason,
  RootExecutionQueueRepository,
} from "../../src/index.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { passLive } from "../helpers/live-time.js";
import { logged, resetLogged } from "../helpers/log.js";
import { rewrittenRow } from "../helpers/queued-row.js";
import { until } from "../helpers/until.js";
import {
  ends,
  kill,
  levers,
  resetRecovery,
  seen,
} from "../infrastructure/fixtures/recovery.workflow.js";
import { DeadlyPayloadApplication } from "./fixtures/deadly-payload.workflow.js";
import {
  cureAll,
  deadly,
  resetDeadly,
  StepsWorkflowStart,
} from "./fixtures/takeover-limit.workflow.js";

/** One that queues, and the four workers three of which die. */
const five = testWith(DeadlyPayloadApplication, {
  storage: "listed",
  instances: [
    { role: ExecutionRole.Ingress },
    { role: ExecutionRole.Worker },
    { role: ExecutionRole.Worker },
    { role: ExecutionRole.Worker },
    { role: ExecutionRole.Worker },
  ],
});
/** Compressed only when it shrinks. */
const LONG = { text: "go ".repeat(500) };
const TENANT = "default";

beforeEach(() => {
  resetRecovery();
  resetDeadly();
  resetLogged();
});

const opened = (): number => deadly.starts.filter((what) => what === "open").length;

/** The worker that took the root last dies as it opens the payload; its lease runs out, and a sweep looks. */
async function crashOpening(clock: VirtualClock, times: number): Promise<void> {
  await until(() => opened() >= times, `the payload opened ${String(times)} times`);
  const holder = seen.leases.at(-1)?.holderInstanceId;
  if (holder === undefined) throw new Error("no instance holds a lease");
  kill(holder);
  await passLive(clock, seconds(92));
}

const alive = (apps: readonly TestApp[]): TestApp => {
  const app = apps.find((_, at) => !levers.dead.has(`instance-${String(at + 1)}`));
  if (app === undefined) throw new Error("no instance is alive");
  return app;
};

const firstOf = (apps: readonly TestApp[]): TestApp => {
  const [first] = apps;
  if (first === undefined) throw new Error("the test runs no instance");
  return first;
};

/** A queued root; without its record: its ingress died after it had saved the row. */
async function queued(app: TestApp, hasRecord: boolean): Promise<string> {
  const { executionId } = await app.enqueue(StepsWorkflowStart, LONG as never);
  if (hasRecord) return executionId;
  const queue = app.resolve(RootExecutionQueueRepository);
  const row = await queue.findByTenantIdAndExecutionId(TENANT, executionId);
  if (row === undefined) throw new Error("no row");
  await queue.withdrawQueuedByExecutionId(TENANT, executionId);
  const lost = { executionId: "execution-lost", threadId: "thread-lost" };
  await queue.enqueue({ ...row, ...lost });
  return lost.executionId;
}

const rowOf = (app: TestApp, executionId: string) =>
  app.resolve(RootExecutionQueueRepository).findByTenantIdAndExecutionId(TENANT, executionId);

describe("#1895: a queued root whose payload ends its worker as it is opened", () => {
  for (const { what, hasRecord } of [
    { what: "with its record", hasRecord: true },
    { what: "whose ingress died before it wrote the record", hasRecord: false },
  ])
    five(
      `${what}: is held at the third takeover, its payload closed until the lift`,
      async ({ apps, clock }) => {
        deadly.steps.add("open");
        const executionId = await queued(firstOf(apps), hasRecord);
        for (const app of apps) await app.ready();
        for (const times of [1, 2, 3]) await crashOpening(clock, times);
        const app = alive(apps);
        await until(async () => (await app.listHeld()).items.length > 0, "a held tree");
        await passLive(clock, seconds(120));

        expect((await app.listHeld()).items).toMatchObject([
          { executionId, reason: HoldReason.TakeoverLimit },
        ]);
        expect(opened()).toBe(3);
        expect(
          logged.findLast((line) => line.code === "execution.taken-over-again")?.message,
        ).toMatch(/lost its process 3 times before its first step/);
        expect((await rowOf(app, executionId))?.status).toBe(ExecutionRecordStatus.Running);

        deadly.steps.clear();
        await app.liftHold({ executionId });
        await passLive(clock, seconds(62));
        await ends(1);
        expect([seen.ends.length, seen.errors]).toEqual([1, []]);
        expect(deadly.starts).toEqual(["open", "open", "open", "first", "second"]);
        cureAll();
      },
    );

  five("with a cancel recorded: is ended with its payload closed", async ({ apps, clock }) => {
    deadly.steps.add("open");
    const executionId = await queued(firstOf(apps), true);
    for (const app of apps) await app.ready();
    await until(() => opened() === 1, "the payload opened");
    const holder = seen.leases.at(-1)?.holderInstanceId;
    // the caller of the cancel died after the durable mark: nobody but the next worker ends the root
    await firstOf(apps)
      .resolve(ExecutionLeaseRepository)
      .requestCancel({ tenantId: TENANT, rootExecutionId: executionId });
    kill(String(holder));
    await passLive(clock, seconds(92));

    const app = alive(apps);
    await until(
      async () => (await rowOf(app, executionId))?.status === ExecutionRecordStatus.Cancelled,
      "the row ended",
    );
    const record = await app
      .resolve(ExecutionRecordRepository)
      .findByTenantIdAndRunId(TENANT, executionId);
    expect(record?.status).toBe(ExecutionRecordStatus.Cancelled);
    expect(deadly.starts).toEqual(["open"]);
    expect(seen.errors).toEqual([]);
    cureAll();
  });

  five(
    "with a payload nobody can read: waits in the queue, never held",
    async ({ apps, clock }) => {
      const [first] = apps;
      if (first === undefined) throw new Error("the test runs no instance");
      const { executionId } = await first.enqueue(StepsWorkflowStart, LONG as never);
      const queue = first.resolve(RootExecutionQueueRepository);
      rewrittenRow(queue, executionId, { payload: "no envelope", payloadCodec: undefined });
      for (const app of apps) await app.ready();
      await until(
        () => logged.some((line) => line.code === "root-queue.refused"),
        "a worker that cannot read it",
      );
      await passLive(clock, seconds(300));

      expect((await rowOf(first, executionId))?.status).not.toBe(ExecutionRecordStatus.Failed);
      expect((await first.listHeld()).items).toEqual([]);
      expect(logged.map((line) => line.code)).not.toContain("execution.taken-over-again");
      expect(deadly.starts).toEqual([]);
    },
  );
});
