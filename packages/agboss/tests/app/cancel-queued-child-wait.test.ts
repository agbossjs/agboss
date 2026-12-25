/**
 * #1850, #1341b — a parent cancelled while its queued child runs: nothing of the parent is undone
 * while the child's step or its `onInterrupted` cleanup still runs, on either instance, on either
 * store; of a child whose worker was lost, not before the child's lease expired.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { ApplicationContext, ExecutionStatus } from "../../src/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { TestConcurrency, testWith, type TestWithOptions } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { UndoDesk } from "../flow/runtime/fixtures/undo.workflow.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  BesideStart,
  QueuedParentStart,
  resetWait,
  WaitApplication,
  waitSeen,
  waitSqliteApplication,
} from "./fixtures/interrupt-wait.workflow.js";

/** One per test: the SQLite application's tests share its file. */
let THREAD = "";
let threads = 0;
const OPTIONS = { instances: 2, concurrency: TestConcurrency.Real } as const;

beforeEach(() => {
  THREAD = `t-queued-wait-${String((threads += 1))}`;
  resetWait();
  vi.stubEnv("AGBOSS_IDEMPOTENCY_SECRET", "queued-wait-idempotency-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** `steps` times 10 s of the clock: every live holder renews and every worker looks on the way. */
async function liveFor(clock: VirtualClock, steps: number): Promise<void> {
  for (let step = 0; step < steps; step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
}

/** The clock goes on, look by look, until the parent's undo ran (20 looks at most). */
async function untilUndone(clock: VirtualClock): Promise<void> {
  for (let step = 0; step < 20 && !waitSeen.log.includes("undo"); step += 1) {
    await liveFor(clock, 1);
    await pause();
  }
}

/** Real time for whatever would go on without waiting to do so. */
const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 300));

function loggedDesk(desk: {
  reserve: { mockResolvedValue: (seat: string) => unknown };
  release: { mockImplementation: (run: () => Promise<void>) => unknown };
}) {
  desk.reserve.mockResolvedValue("seat-1");
  desk.release.mockImplementation(() => {
    waitSeen.log.push("undo");
    return Promise.resolve();
  });
}

/** The parent on the first instance, its child's step under way on the instance `isBeside` says. */
async function running(
  apps: readonly TestApp[],
  clock: VirtualClock,
  isBeside: boolean,
  start: Class = QueuedParentStart,
): Promise<TestApp> {
  const root = instance(apps, 0);
  const other = instance(apps, 1);
  // the instance whose workers are ready first claims what the root queues
  if (isBeside) await other.ready();
  await root.ready();
  execute(root, start, { guest: "ada" }, { threadId: THREAD }).catch(() => undefined);
  // a claim on a shared file may need a worker's next look
  await until(async () => {
    if (!waitSeen.log.includes("step:begun")) await clock.advance(seconds(1));
    return waitSeen.log.includes("step:begun");
  }, "the child's step");
  await other.ready();
  const own = root.get(ApplicationContext).instanceId;
  expect(waitSeen.ranOn === own).toBe(!isBeside);
  return root;
}

const statusesOf = async (app: TestApp): Promise<readonly string[]> =>
  (await app.getStatusHistory(THREAD)).map((change) => change.toStatus);

const STORES: readonly (readonly [string, TestWithOptions, () => typeof WaitApplication])[] = [
  ["in-memory", OPTIONS, () => WaitApplication],
  ["SQLite", { ...OPTIONS, storage: "listed" }, waitSqliteApplication],
];

for (const [store, options, application] of STORES) {
  const testOf = () => testWith(application(), options);
  const beside = testOf();
  const remote = testOf();
  const lost = testOf();
  const given = testOf();

  describe(`a cancel of a parent whose queued child runs (${store})`, () => {
    for (const isBeside of [false, true]) {
      const where = isBeside ? "another instance" : "the parent's instance";
      const test = isBeside ? remote : beside;
      test(`the child on ${where}: its step returns and its cleanup ends before the undo`, async ({
        apps,
        clock,
        mockService,
      }) => {
        loggedDesk(mockService(UndoDesk));
        const root = await running(apps, clock, isBeside);
        const cancel = root.cancel(THREAD).catch((error: unknown) => error);
        await pause();
        // to the worker's look and no further: the cleanup's own bound runs from there
        for (let step = 0; step < 3 && !waitSeen.log.includes("step:returned"); step += 1) {
          await liveFor(clock, 1);
          await pause();
        }
        const held = [...waitSeen.log];
        waitSeen.let();
        await cancel;
        await untilUndone(clock);

        expect(held).toEqual(["step:begun", "step:returned", "cleanup:begun:cancelled"]);
        expect(waitSeen.log).toEqual([...held, "cleanup:done", "undo"]);
        expect(await statusesOf(root)).toContain(ExecutionStatus.Cancelled);
      });
    }

    given(
      "a failed join gives a child up: its undo waits for its queued child",
      async ({ apps, clock, mockService }) => {
        loggedDesk(mockService(UndoDesk));
        const root = await running(apps, clock, true, BesideStart);
        waitSeen.fail();
        await pause();
        for (let step = 0; step < 3 && !waitSeen.log.includes("step:returned"); step += 1) {
          await liveFor(clock, 1);
          await pause();
        }
        const held = [...waitSeen.log];
        waitSeen.let();
        await untilUndone(clock);

        expect(held.slice(0, 2)).toEqual(["step:begun", "step:returned"]);
        expect(held).not.toContain("undo");
        expect(waitSeen.log.slice(-2)).toEqual(["cleanup:done", "undo"]);
        expect((await statusesOf(root)).at(-1)).toBe(ExecutionStatus.Finished);
      },
    );

    lost(
      "the child's worker lost: no undo before its lease expired",
      async ({ apps, clock, leases, mockService }) => {
        loggedDesk(mockService(UndoDesk));
        const root = await running(apps, clock, true);
        const worker = instance(apps, 1);
        leases.freeze(worker);
        const cancel = root.cancel(THREAD).catch((error: unknown) => error);
        await pause();
        const before = [...waitSeen.log];
        await untilUndone(clock);
        await cancel;
        const after = [...waitSeen.log];
        const statuses = await statusesOf(root);
        // the test's end: the frozen worker comes back, so that its instance can close
        waitSeen.let();
        leases.thaw(worker);
        await liveFor(clock, 3);

        expect(before).not.toContain("undo");
        expect(after.filter((line) => line === "undo")).toHaveLength(1);
        expect(statuses).toContain(ExecutionStatus.Cancelled);
      },
    );
  });
}
