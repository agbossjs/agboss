/**
 * #1850 — a worker claims a queued root and waits in the application's own `maxSpend` past its lease. Another worker takes the
 * root over and pays. Whatever the late call then comes to, the root and its queue row are the other worker's: `failed` is not
 * written over a payment that nobody would refund.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { TestExecutionBudget } from "../flow/fixtures/budgets.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  PayingWorkflowStart,
  RemoteEffectsApplication,
  remoteEffects,
  resetRemoteEffects,
} from "./fixtures/remote-effects.workflow.js";

const test = testWith(RemoteEffectsApplication, {
  instances: 2,
  concurrency: TestConcurrency.Real,
});

beforeEach(resetRemoteEffects);
afterEach(() => {
  vi.restoreAllMocks();
});

const statusOf = async (app: TestApp, executionId: string) =>
  (await app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", executionId))
    ?.status;

const rowOf = async (app: TestApp, executionId: string) => {
  const queue = app.resolve(RootExecutionQueueRepository);
  return (await queue.findByTenantIdAndExecutionId("default", executionId))?.status;
};

/** The next `maxSpend` waits until `goOn`; then it fails, or answers. */
function stalledBudget(isFailing: boolean) {
  const at = { isAsked: false, goOn: (): void => undefined };
  const stalled = new Promise<void>((resolve) => {
    at.goOn = resolve;
  });
  vi.spyOn(TestExecutionBudget.prototype, "maxSpend").mockImplementationOnce((async () => {
    at.isAsked = true;
    await stalled;
    if (isFailing) throw new Error("the limits service is unreachable");
    return 100;
  }) as never);
  return at;
}

describe("#1850: a queued root whose first worker stalled before it began", () => {
  for (const [what, isFailing] of [
    ["fails", true],
    ["answers", false],
  ] as const)
    test(`its late call ${what}: the root ends answered, by the worker that pays, and nothing is refunded`, async ({
      apps,
      clock,
      leases,
    }) => {
      const [first, second] = [instance(apps, 0), instance(apps, 1)];
      await first.ready();
      const queue = first.resolve(RootExecutionQueueRepository);
      const claims = vi.spyOn(queue, "claimNextQueued").mockResolvedValue(undefined);
      const item = { name: "item-1", delay: 0, outcome: "ok" };
      const { executionId } = await first.enqueue(PayingWorkflowStart, item as never);
      const budget = stalledBudget(isFailing);
      claims.mockRestore();
      await until(async () => {
        await clock.advance(seconds(5));
        await settle();
        return budget.isAsked;
      }, "the first worker in the application's maxSpend");
      // the first worker's process stands still from here on: no renewal, no claim
      vi.spyOn(queue, "claimNextQueued").mockResolvedValue(undefined);
      leases.freeze(first);
      await second.ready();
      await until(async () => {
        await clock.advance(seconds(10));
        await settle();
        return remoteEffects.payments.length === 1;
      }, "the payment on the other worker");

      leases.thaw(first);
      budget.goOn();
      await settle();

      expect(await statusOf(second, executionId)).toBe("running");
      expect(await rowOf(second, executionId)).toBe("running");
      remoteEffects.payments[0]?.pay();
      await until(async () => {
        await clock.advance(seconds(10));
        await settle();
        return (await statusOf(second, executionId)) !== "running";
      }, "the end of the root");
      expect(await statusOf(second, executionId)).toBe("answered");
      expect(remoteEffects.paid).toHaveLength(1);
      expect(remoteEffects.refunds).toEqual([]);
    });
});
