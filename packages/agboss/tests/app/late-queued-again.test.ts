/**
 * #1890, #1850 — a worker meets a pause after it moved a root's record and stalls past its lease in the write that says `queued` again.
 * The root is unpaused, another worker runs it and pays. The late write is refused: written, a cancel would end the root as one that
 * never ran, its payment kept and named nowhere.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
  RootExecutionQueueRepository,
} from "../../src/index.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { RecordEnd } from "../../src/turns/index.js";
import { seconds } from "../../src/units/index.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  PayingWorkflowStart,
  RemoteEffectsApplication,
  remoteEffects,
  resetRemoteEffects,
} from "./fixtures/remote-effects.workflow.js";

const three = testWith(RemoteEffectsApplication, {
  instances: 3,
  concurrency: TestConcurrency.Real,
});
const ITEM = { name: "item-1", delay: 0, outcome: "ok" };
const { Queued, Running, Answered, Cancelled } = ExecutionRecordStatus;

beforeEach(resetRemoteEffects);
afterEach(() => {
  vi.restoreAllMocks();
});

async function pass(clock: VirtualClock, isDone: () => Promise<boolean> | boolean, what: string) {
  await until(async () => {
    await clock.advance(seconds(5));
    await settle();
    return isDone();
  }, what);
}

/** `worker` pauses the thread as it moves the record to `running`, then stands still in the write that puts it back; `land` writes it. */
function stalled(worker: TestApp, operator: TestApp, threadOf: () => string) {
  const at = { isLost: false, land: undefined as (() => Promise<RecordEnd>) | undefined };
  const records = worker.resolve(ExecutionRecordRepository);
  const move = records.completeIfStatus.bind(records);
  vi.spyOn(records, "completeIfStatus").mockImplementationOnce(async (...args) => {
    await until(() => threadOf() !== "", "the thread");
    await operator.pause(threadOf());
    return move(...args);
  });
  const putBack = records.completeUnderLease.bind(records);
  vi.spyOn(records, "completeUnderLease").mockImplementationOnce(
    (...args) =>
      new Promise(() => {
        at.land = () => putBack(...args);
      }),
  );
  const queue = worker.resolve(RootExecutionQueueRepository);
  const claim = queue.claimNextQueued.bind(queue);
  vi.spyOn(queue, "claimNextQueued").mockImplementation((...args) =>
    at.isLost ? Promise.resolve(undefined) : claim(...args),
  );
  return at;
}

describe("a worker that stalls as it puts a paused root back to `queued`", () => {
  for (const { then, status, refunds } of [
    { then: "finishes", status: Answered, refunds: 0 },
    { then: "is cancelled", status: Cancelled, refunds: 1 },
  ])
    three(
      `its late write is refused, and the root another one runs ${then}`,
      async ({ apps, clock, leases }) => {
        const [first, second, operator] = [0, 1, 2].map((at) => instance(apps, at)) as [
          TestApp,
          TestApp,
          TestApp,
        ];
        let threadId = "";
        await first.ready();
        const at = stalled(first, operator, () => threadId);
        await operator.ready();
        const root = await first.enqueue(PayingWorkflowStart, ITEM as never);
        ({ threadId } = root);
        const records = operator.resolve(ExecutionRecordRepository);
        const statusNow = async () =>
          (await records.findByTenantIdAndRunId("default", root.executionId))?.status;
        await pass(clock, () => at.land !== undefined, "the first worker in the write");
        leases.freeze(first);
        at.isLost = true;
        operator.unpause(threadId).catch(() => undefined);
        await second.ready();
        await pass(clock, () => remoteEffects.payments.length > 0, "another worker pays");

        expect(await at.land?.()).toBe(RecordEnd.LeaseLost);

        expect(await statusNow()).toBe(Running);
        // the sweeps look at the root
        for (let look = 0; look < 16; look += 1) await pass(clock, () => true, "a look");
        expect(await statusNow()).not.toBe(Queued);
        const [payment] = remoteEffects.payments;
        if (refunds > 0) {
          operator.cancel(threadId).catch(() => undefined);
          await pass(clock, () => payment?.signal.aborted === true, "the cancel at the payment");
        }
        payment?.pay();
        await pass(clock, async () => (await statusNow()) === status, `the root ${status}`);
        expect(remoteEffects.paid).toHaveLength(1);
        expect(remoteEffects.refunds).toHaveLength(refunds);
        leases.thaw(first);
      },
    );
});
