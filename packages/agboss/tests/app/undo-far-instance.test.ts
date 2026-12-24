/**
 * #1860: a queued child whose charge ran on another instance, cancelled: its refund belongs to its tree there too, and a refund that
 * fails fails the execution where it was called. Two instances on one SQLite file; the clock is the test's.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ApplicationContext, ExecutionRecordRepository } from "../../src/index.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { outbound, resetOutbound, undoApplicationOf } from "./fixtures/undo-outbound.fixture.js";

sqliteFilePerTest();
beforeEach(resetOutbound);

const THREAD = "t-undo";
const TREE = { tenantId: "default", rootExecutionId: "execution-1" };
const { application, starts } = undoApplicationOf("two", "none", true);
const test = testWith(application, { storage: "listed", instances: 2 });

/** Runs the queued child on the second instance for the first, cancelled once its charge was made: how the call ended. */
async function cancelledFar(
  apps: readonly TestApp[],
  clock: VirtualClock,
  step: Milliseconds = seconds(10),
): Promise<unknown> {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  await second.ready();
  await first.ready();
  // the first instance's own worker finds nothing in the queue: the second runs the child
  vi.spyOn(
    first.resolve(ChildExecutionQueueRepository),
    "claimFirstByStatusQueuedOrderByDepthDesc",
  ).mockResolvedValue(undefined);
  outbound.afterCharge = () => first.cancel(THREAD);
  let ended: unknown;
  const call = execute(first, starts.far, { text: "pay" }, { threadId: THREAD }).then(
    ({ status }) => (ended = status),
    (error: unknown) => (ended = error),
  );
  await until(async () => {
    await clock.advance(step);
    return ended !== undefined;
  }, "the cancelled call to end");
  await call;
  expect(outbound.chargedOn).toBe(second.resolve(ApplicationContext).instanceId);
  expect(outbound.chargedOn).not.toBe(first.resolve(ApplicationContext).instanceId);
  return ended;
}

describe("the undo of a child that ran on another instance", () => {
  test("its refund is sent once, in its tree", async ({ apps, clock }) => {
    expect(await cancelledFar(apps, clock)).toBe("cancelled");

    expect(outbound.sent).toEqual(["charge", "refund"]);
    expect(outbound.refundRan).toMatchObject({ parent: "execution-1", root: "execution-1" });
    const listed = await apps[0]?.outboundCallsOf(TREE);
    expect(listed?.map((call) => call.name)).toEqual(["charge", "refund"]);
  });

  test("a refund that fails is told to the caller", async ({ apps, clock }) => {
    outbound.isRefundFailing = true;

    expect(await cancelledFar(apps, clock)).toMatchObject({
      code: "execution.compensation-failed",
      failures: [{ compensated: { component: { name: "charge-action" } } }],
    });
  });

  test("#1892: the root's record is not terminal while the undo runs, so no look of the child's watch cuts it", async ({
    apps,
    clock,
  }) => {
    const seen: (string | undefined)[] = [];
    const statusNow = async (): Promise<void> => {
      const root = await apps[0]
        ?.resolve(ExecutionRecordRepository)
        .findByTenantIdAndRunId(TREE.tenantId, TREE.rootExecutionId);
      seen.push(root?.status);
    };
    outbound.beforeRefund = async () => {
      await statusNow();
      // a look of a watch (every 10 s) passes while the undo is at work
      await clock.sleep(seconds(12));
      await statusNow();
    };

    // second by second: one jump over the 12 s would reach the undo's own deadline (15 s) with them
    expect(await cancelledFar(apps, clock, seconds(1))).toBe("cancelled");

    expect(seen).toEqual(["running", "running"]);
    expect(outbound.sent).toEqual(["charge", "refund"]);
  });
});
