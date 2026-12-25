/**
 * #1850 — a holder stalls right before it writes `failed`; its lease runs out and another instance continues the tree. The late
 * write is refused by the store: it neither ends a tree that is at work nor replaces the end the other instance wrote.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { Application } from "../../src/application/application.js";
import { ExecutionLeaseLostError, ExecutionStatus } from "../../src/index.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
} from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import { ThreadStatus } from "../../src/turns/status-transition.js";
import { hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import {
  failedOnce,
  FailedOnceStart,
  FailedOnceWorkflow,
} from "./fixtures/failed-once.workflow.js";
import { instance, rejectionOf, settle } from "./fixtures/fence-takeover.js";

@Application({
  name: "late-failure-application",
  version: "1.0.0",
  workflows: [FailedOnceWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
})
class LateFailureApplication {}

const test = testWith(LateFailureApplication, { instances: 2, concurrency: TestConcurrency.Real });
const THREAD = "t-late-failure";

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  failedOnce.runs = 0;
});

describe("#1850: `failed` written late, by a holder that lost the tree", () => {
  test("the other instance's answer stays, and the late call hands over", async ({
    apps,
    clock,
    leases,
  }) => {
    const [first, second] = [instance(apps, 0), instance(apps, 1)];
    await Promise.all([first.ready(), second.ready()]);
    const records = first.resolve(ExecutionRecordRepository);
    let goOn = (): void => undefined;
    const stalled = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const write = records.completeUnderLease.bind(records);
    const late = vi.spyOn(records, "completeUnderLease").mockImplementationOnce(async (...end) => {
      await stalled;
      return write(...end);
    });
    const item = { name: "item-1", delay: 0, outcome: "ok" };
    const call = rejectionOf(execute(first, FailedOnceStart, item, { threadId: THREAD }));
    await until(() => late.mock.calls.length === 1, "the failure about to be written");
    leases.freeze(first);
    const lastStatus = async () => (await second.getStatusHistory(THREAD)).at(-1)?.toStatus;
    await until(async () => {
      await clock.advance(seconds(5));
      await settle();
      return (await lastStatus()) === ThreadStatus.Finished;
    }, "the tree finished on the other instance");

    goOn();
    const error = await call;

    expect(error).toBeInstanceOf(ExecutionLeaseLostError);
    expect(await lastStatus()).toBe(ThreadStatus.Finished);
    expect(failedOnce.runs).toBe(2);
  });

  test("its record ended under its own lease: nothing is written over it, and what is left of the tree is removed", async ({
    apps,
  }) => {
    const first = instance(apps, 0);
    await first.ready();
    const records = first.resolve(ExecutionRecordRepository);
    const write = records.completeUnderLease.bind(records);
    vi.spyOn(records, "completeUnderLease").mockImplementationOnce(async (id, outcome, ...end) => {
      await records.complete(id, { ...outcome, status: ExecutionRecordStatus.Answered });
      return write(id, outcome, ...end);
    });
    const removed = vi.spyOn(first.resolve(ExecutionTreeRepository), "deleteAllInTree");
    const item = { name: "item-1", delay: 0, outcome: "ok" };

    const error = await rejectionOf(execute(first, FailedOnceStart, item, { threadId: THREAD }));

    expect(error).toBeInstanceOf(ExecutionLeaseLostError);
    const statuses = (await first.getStatusHistory(THREAD)).map(({ toStatus }) => toStatus);
    expect(statuses).toEqual([ThreadStatus.Running, ThreadStatus.Finished]);
    expect(removed).toHaveBeenCalledOnce();
  });

  test("a finish that was written and still rejected: the call has its answer, nothing is written over it", async ({
    apps,
  }) => {
    const first = instance(apps, 0);
    await first.ready();
    failedOnce.runs = 1;
    const records = first.resolve(ExecutionRecordRepository);
    const write = records.completeUnlessInterrupted.bind(records);
    vi.spyOn(records, "completeUnlessInterrupted").mockImplementationOnce(async (...finish) => {
      expect(await write(...finish)).toBe(true);
      throw new Error("connection reset after the commit");
    });
    const item = { name: "item-1", delay: 0, outcome: "ok" };

    const output = await execute(first, FailedOnceStart, item, { threadId: THREAD });

    expect(output.status).toBe(ExecutionStatus.Finished);
    const statuses = (await first.getStatusHistory(THREAD)).map(({ toStatus }) => toStatus);
    expect(statuses).toEqual([ThreadStatus.Running, ThreadStatus.Finished]);
  });
});
