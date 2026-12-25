/**
 * #1868: an undo begun under a queued child's lease and ended under its root's. The queued child's instance undoes the charge and
 * stops before, during or right after the refund's call; the execution is cancelled, and the root's holder undoes the same step.
 * The refund is sent once, whoever began it, and an effect the undo wrote is not written again.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ApplicationContext } from "../../src/index.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  outbound,
  PAYER,
  resetOutbound,
  undoApplicationOf,
  type HangsAt,
} from "./fixtures/undo-outbound.fixture.js";

sqliteFilePerTest();
beforeEach(() => {
  resetOutbound();
  outbound.isCounted = true;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const THREAD = "t-undo";
const TREE = { tenantId: "default", rootExecutionId: "execution-1" };
/**
 * What a queued child leaves its own child to charge; with a child more above it and one more below. (The queued child's own
 * charge is its launcher's to undo, never its worker's: that undo has one lease.)
 */
const PARTS = ["below", "deepBelow"] as const;

/** `first` launches `part`, whose queued child only `second` runs; until the refund hangs there. */
async function refundBegun(
  [first, second]: readonly [TestApp, TestApp],
  clock: VirtualClock,
  start: Parameters<typeof execute>[1],
  hangs: HangsAt,
): Promise<{ readonly ended: () => unknown; readonly call: Promise<unknown> }> {
  await second.ready();
  await first.ready();
  vi.spyOn(
    first.resolve(ChildExecutionQueueRepository),
    "claimFirstByStatusQueuedOrderByDepthDesc",
  ).mockResolvedValue(undefined);
  outbound.hangsOnce = hangs;
  let ended: unknown;
  const call = execute(first, start, { text: "pay" }, { threadId: THREAD }).then(
    ({ status }) => (ended = status),
    (error: unknown) => (ended = error),
  );
  await until(async () => {
    await clock.advance(seconds(1));
    return outbound.refundOn.length > 0 && outbound.hangsOnce === undefined;
  }, "the refund to begin on the second instance");
  expect(outbound.refundOn).toEqual([second.resolve(ApplicationContext).instanceId]);
  return { ended: () => ended, call };
}

const pairOf = ([first, second]: readonly TestApp[]): readonly [TestApp, TestApp] => {
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  return [first, second];
};

for (const isSqlite of [false, true]) {
  const name = isSqlite ? "sqlite" : "memory";
  const { application, starts } = undoApplicationOf(`leases-${name}`, "none", isSqlite);
  const test = testWith(application, {
    instances: 2,
    ...(isSqlite ? { storage: "listed" as const } : {}),
  });

  describe(`an undo that changes its lease (${name})`, () => {
    for (const part of PARTS)
      for (const hangs of ["begun", "sent", "answered"] as const)
        test(`${part}: the refund ${hangs} as its instance stops, then a cancel: sent once`, async ({
          apps,
          clock,
        }) => {
          const [first, second] = pairOf(apps);
          const begun = await refundBegun([first, second], clock, starts[part], hangs);
          const closed = second.close({ timeout: seconds(2) });
          await clock.advance(seconds(2));
          await closed;

          let isCancelled = false;
          const cancel = first.cancel(THREAD).then(() => (isCancelled = true));
          await until(async () => {
            await clock.advance(seconds(1));
            return isCancelled && begun.ended() !== undefined;
          }, "the cancelled call to end");
          await Promise.all([cancel, begun.call]);

          expect(begun.ended()).toBe("cancelled");
          expect(outbound.sent).toEqual(["charge", "refund"]);
          expect(outbound.counted).toBe(1);
          expect(outbound.refundOn[1]).toBe(first.resolve(ApplicationContext).instanceId);
          // the one row, moved on by the root's holder when the first left it unanswered
          const calls = await first.outboundCallsOf(TREE);
          expect(calls.map((call) => [call.name, call.status])).toEqual([
            ["charge", "completed"],
            ["refund", "completed"],
          ]);
          // written under the child's lease, the refund moved on under the root's: the erasure finds both
          expect(JSON.stringify(calls)).toContain(PAYER);
          // the erasure waits as long as a holder trusts a lease, so that no late write of one follows it (#1892)
          let isErased = false;
          const erasure = first.eraseData({ threadId: THREAD }).finally(() => (isErased = true));
          await until(async () => {
            await clock.advance(seconds(1));
            return isErased;
          }, "the erasure to end");
          await erasure;
          expect(JSON.stringify(await first.outboundCallsOf(TREE))).not.toContain(PAYER);
        });

    // at once: the end waits for the lost worker's lease (#1850), whose checkpoint has the refund it began
    test.for([
      ["at once", 0],
      ["once its lease ran out", 40],
    ] as const)(
      "the instance crashes with the refund sent, a cancel %s: sent once",
      async ([, waited], { apps, clock }) => {
        const [first, second] = pairOf(apps);
        const begun = await refundBegun([first, second], clock, starts.below, "sent");
        // watched, and held off: the stopping worker must leave the lease to run out, as if its process were gone
        const released = vi
          .spyOn(second.resolve(ExecutionLeaseRepository), "release")
          .mockResolvedValue(undefined);
        const closed = second.close({ timeout: seconds(2) });
        await clock.advance(seconds(2));
        await closed;
        // the refund still runs as the instance goes: its lease is left to run out (#1850), nothing gives it back
        expect(released).not.toHaveBeenCalled();
        for (let passed = 0; passed < waited; passed += 1) await clock.advance(seconds(1));

        const cancel = first.cancel(THREAD);
        await until(async () => {
          await clock.advance(seconds(1));
          return begun.ended() !== undefined;
        }, "the cancelled call to end");
        await Promise.all([cancel, begun.call]);

        expect(begun.ended()).toBe("cancelled");
        expect(outbound.sent).toEqual(["charge", "refund"]);
        const calls = await first.outboundCallsOf(TREE);
        expect(calls.map((call) => call.status)).toEqual(["completed", "completed"]);
      },
    );
  });
}
