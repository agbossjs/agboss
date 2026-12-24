/**
 * #333, #946: the answer of a reassigned pause, given to a child on any instance. Its queue row may name the pause by any id
 * of its chain — a row written earlier names the live one, the child's interrupt the first —: it is the same answer at any
 * depth. And an answer that matches nothing the child waits at is never marked taken: the tree keeps it for its next pass.
 */
import { describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { ExecutionStatus } from "../../src/index.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  DeskTwoChannel,
  MovedApplication,
  MovedDeepStart,
  MovedFarStart,
  MovedRootStart,
} from "./fixtures/reassigned-child.fixture.js";

sqliteFilePerTest();
const DESK = { actor: { id: "desk-lead" } };

/** Every row `app` queues with an answer for `from` names it `to`; gives how many did, and a way to stop. */
function rowsNaming(app: TestApp, from: string, to: string) {
  const queue = app.resolve(ChildExecutionQueueRepository);
  const save = queue.saveIfAbsent.bind(queue);
  const seen = { count: 0 };
  const spy = vi.spyOn(queue, "saveIfAbsent").mockImplementation((row) => {
    const run = JSON.parse(row.run) as { type: string; data: string };
    const text = Buffer.from(run.data, "base64").toString("utf8");
    if (!text.includes(from)) return save(row);
    seen.count += 1;
    const data = Buffer.from(text.replaceAll(from, to)).toString("base64");
    return save({ ...row, run: JSON.stringify({ ...run, data }) });
  });
  return { seen, stop: () => spy.mockRestore() };
}

/** A run that waits in its child, its pause given to the second desk: the first id and the live one. */
async function moved(app: TestApp, start: Class) {
  await app.ready();
  const run = await execute(app, start, { orderId: "o-1" }, { threadId: "moved-1" });
  const pauses = app.resolve(PausedExecutionRepository);
  const records = () => pauses.findAllByTenantIdAndRootExecutionId("default", run.executionId);
  const pending = async (): Promise<string> =>
    (await records()).find((pause) => pause.status === PauseStatus.Pending)?.pauseId ?? "none";
  const first = await pending();
  await app.reassignPause({ pauseId: first, channel: DeskTwoChannel, assignees: ["deputy"] }, DESK);
  const live = await pending();
  const statusOfLive = async () =>
    (await records()).find((pause) => pause.pauseId === live)?.status;
  return { first, live, statusOfLive };
}

describe("the answer of a reassigned pause of a child on any instance", () => {
  const test = testWith(MovedApplication);

  for (const [where, start] of [
    ["the child", MovedRootStart],
    ["a child of the child, in its process", MovedDeepStart],
    ["a child of the child, on any instance too", MovedFarStart],
  ] as const)
    for (const isLive of [false, true])
      test(`${where}: is taken from a row that names ${isLive ? "the live id" : "the interrupt's id"}`, async ({
        app,
      }) => {
        const { first, live, statusOfLive } = await moved(app, start);
        expect(live).not.toBe(first);
        const { seen } = rowsNaming(app, first, isLive ? live : first);

        const ended = await app.resume({ pauseId: live, decision: { isApproved: true } }, DESK);

        expect(seen.count).toBeGreaterThan(0);
        expect(ended.status).toBe(ExecutionStatus.Finished);
        expect(await statusOfLive()).toBe(PauseStatus.Taken);
      });

  test("an answer its row names by no pause of the tree stays recorded, and a later pass takes it", async ({
    app,
    clock,
  }) => {
    const { first, live, statusOfLive } = await moved(app, MovedRootStart);
    const { seen, stop } = rowsNaming(app, first, "no-such-pause");

    const rested = await app.resume({ pauseId: live, decision: { isApproved: true } }, DESK);

    expect(seen.count).toBe(1);
    expect(rested.status).toBe(ExecutionStatus.Paused);
    expect(await statusOfLive()).toBe(PauseStatus.Resolved);
    stop();
    for (let look = 0; look < 4; look += 1) await passLive(clock, seconds(31));
    expect(await statusOfLive()).toBe(PauseStatus.Taken);
  });
});
