/**
 * #1852: a cancel while the charge is still at work, followed by a graceful close before the
 * refund is sent (root, local child, queued child; charge returns 0 s or 3 s after the cancel).
 * The refund must still run exactly once.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionHistoryRepository } from "../../src/index.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { outbound, resetOutbound, undoApplicationOf } from "./fixtures/undo-outbound.fixture.js";

sqliteFilePerTest();
beforeEach(() => {
  resetOutbound();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const THREAD = "t-late-cancel-close";

const statusOf = async (app: TestApp): Promise<unknown> => {
  const [root] = await app.resolve(ExecutionHistoryRepository).findAllByExecutionId("execution-1");
  return root?.status;
};

for (const store of ["memory", "sqlite"] as const) {
  const { application, starts } = undoApplicationOf(
    `late-cancel-close-${store}`,
    "none",
    store === "sqlite",
  );
  const pair = testWith(application, { storage: "listed", instances: 2 });

  describe(`#1852 (${store}): a cancel while the charge is still at work, then the instance closes before the refund is sent`, () => {
    for (const part of ["root", "child", "far"] as const)
      for (const late of [0, 3] as const)
        for (const lost of [false, true] as const)
          pair(
            `${part} charge returns ${String(late)}s after the cancel, instance ${lost ? "closed" : "kept"}`,
            async ({ apps, clock }) => {
              const [first, second] = apps;
              if (first === undefined || second === undefined) throw new Error("two instances run");
              await first.ready();
              await second.ready();
              vi.spyOn(
                second.resolve(ChildExecutionQueueRepository),
                "claimFirstByStatusQueuedOrderByDepthDesc",
              ).mockResolvedValue(undefined);
              const zero = clock.now().getTime();
              const at = () => (clock.now().getTime() - zero) / 1000;
              let isAtUndo = false;
              let isGone = false;
              outbound.afterCharge = async () => {
                await first.cancel(THREAD);
                const from = at();
                while (at() - from < late) await new Promise((resolve) => setImmediate(resolve));
              };
              outbound.beforeRefund = async () => {
                if (!lost || isAtUndo) {
                  isAtUndo = true;
                  return;
                }
                isAtUndo = true;
                await new Promise((_resolve, reject) => {
                  void (async () => {
                    while (!isGone) await new Promise((resolve) => setImmediate(resolve));
                    reject(new Error("the instance is gone"));
                  })();
                });
              };
              const run = execute(first, starts[part], { text: "pay" }, { threadId: THREAD });
              run.catch(() => undefined);
              await until(async () => {
                await clock.advance(seconds(1));
                return isAtUndo;
              }, "the undo to begin");
              if (lost) {
                const closed = first.close({ timeout: seconds(2) });
                await clock.advance(seconds(2));
                await closed;
                isGone = true;
                await run.catch(() => undefined);
              }
              for (let n = 0; n < 60; n += 1) await clock.advance(seconds(10));
              expect(outbound.sent).toEqual(["charge", "refund"]);
              expect(await statusOf(second)).toBe("cancelled");
            },
          );
  });
}
