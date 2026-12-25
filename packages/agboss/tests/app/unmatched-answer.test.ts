/**
 * #333: an answer that matches nothing its child waits at. The pass that brings it no further must not repeat: nothing runs
 * twice in it, yet its observers are told and its rows written each time. So the tree is held, for an operator to see, until it is lifted.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { holdRemedyOf } from "../../src/application/hold-remedies.js";
import { ExecutionStatus, HoldReason } from "../../src/index.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import {
  callTool,
  callTools,
  replyWith,
  testWith,
  type WorkflowFixtures,
} from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  counted,
  PaidDto,
  PayerAgent,
  PayTool,
  ReadTool,
  resetCounted,
  UnmatchedApplication,
  UnmatchedStart,
} from "./fixtures/unmatched-answer.fixture.js";

sqliteFilePerTest();
beforeEach(resetCounted);

/** A tree at rest in both branches; every row its child is queued with from now on names no pause of the tree. */
async function waiting({ app, mockModel }: Pick<WorkflowFixtures, "app" | "mockModel">) {
  const model = { calls: 0 };
  mockModel(PayerAgent).respondWith(() => {
    model.calls += 1;
    return model.calls === 1
      ? callTools(callTool(ReadTool, { text: "a" }), callTool(PayTool, { text: "b" }))
      : replyWith(PaidDto, { paid: "b" });
  });
  await app.ready();
  const run = await execute(app, UnmatchedStart, { text: "go" }, { threadId: "unmatched-1" });
  const pauses = app.resolve(PausedExecutionRepository);
  const pauseAt = async (target: string) => {
    const all = await pauses.findAllByTenantIdAndRootExecutionId("default", run.executionId);
    const found = all.find((pause) => pause.target === target);
    if (found === undefined) throw new Error(`no pause at ${target}`);
    return found;
  };
  const asked = await pauseAt("asked-external-task");
  const queue = app.resolve(ChildExecutionQueueRepository);
  const save = queue.saveIfAbsent.bind(queue);
  const rows = vi.spyOn(queue, "saveIfAbsent").mockImplementation((row) => {
    const kept = JSON.parse(row.run) as { type: string; data: string };
    const text = Buffer.from(kept.data, "base64").toString("utf8");
    const data = Buffer.from(text.replaceAll(asked.pauseId, "no-such-pause")).toString("base64");
    return save({ ...row, run: JSON.stringify({ ...kept, data }) });
  });
  const written = async () => ({
    acts: [...counted.acts],
    told: [...counted.told],
    calls: model.calls,
    rows: rows.mock.calls.length,
    history: (await app.getStatusHistory("unmatched-1")).length,
  });
  const answer = () =>
    app.resume({ pauseId: asked.pauseId, decision: { text: "yes" } }, { actor: { id: "desk" } });
  return { answer, pauseAt, rows, written };
}

describe("an answer that reaches no step", () => {
  const test = testWith(UnmatchedApplication, { storage: "listed" });

  test("holds the tree after one pass: no look repeats it, and nothing that acts ran again", async ({
    app,
    clock,
    mockModel,
  }) => {
    const { answer, pauseAt, written } = await waiting({ app, mockModel });

    const rested = await answer();

    expect(rested).toMatchObject({
      status: ExecutionStatus.Paused,
      isHeld: true,
      holdReason: HoldReason.AnswerNotTaken,
    });
    const after = await written();
    // two rows of one pass: the parent cannot tell an answer that matches nothing from one the worker's build cannot use (#1614), so it
    // hands it down once more, for a worker of its own build only; that one leaves it too, and the tree is held
    expect(after).toMatchObject({ acts: ["before", "child", "ask"], calls: 1, rows: 2 });
    for (let look = 0; look < 10; look += 1) await passLive(clock, seconds(31));
    expect(await written()).toEqual(after);
    expect((await pauseAt("asked-external-task")).status).toBe(PauseStatus.Resolved);
    const held = await app.listHeld({ reason: HoldReason.AnswerNotTaken });
    expect(held.items).toHaveLength(1);
  });

  test("a lift gives the answer to the next pass: held again if it still matches nothing, else the tree goes on", async ({
    app,
    clock,
    mockModel,
  }) => {
    const { answer, pauseAt, rows, written } = await waiting({ app, mockModel });
    const { executionId } = await answer();

    expect(await app.liftHold({ executionId })).toMatchObject({ changed: 1 });
    for (let look = 0; look < 4; look += 1) await passLive(clock, seconds(31));
    expect((await app.listHeld({ reason: HoldReason.AnswerNotTaken })).items).toHaveLength(1);

    rows.mockRestore();
    expect(await app.liftHold({ executionId })).toMatchObject({ changed: 1 });
    for (let look = 0; look < 4; look += 1) await passLive(clock, seconds(31));
    expect((await app.listHeld({})).items).toHaveLength(0);
    expect((await pauseAt("asked-external-task")).status).toBe(PauseStatus.Taken);
    const approval = await pauseAt("owner-tool-approval");
    const ended = await app.resume({ pauseId: approval.pauseId, decision: { approved: true } });
    expect(ended.status).toBe(ExecutionStatus.Finished);
    expect(await written()).toMatchObject({
      acts: ["before", "child", "ask", "read", "pay", "both"],
      calls: 2,
    });
  });

  test("while it is held the operator's advice is what works: no answer is accepted, a cancel ends it", async ({
    app,
    mockModel,
  }) => {
    const { answer, pauseAt } = await waiting({ app, mockModel });
    const { executionId } = await answer();
    const { action } = holdRemedyOf(HoldReason.AnswerNotTaken);
    expect(action).toMatch(/app\.listPauses.*lift it.*no new one is accepted.*holds cancel/u);

    await expect(answer()).rejects.toMatchObject({ code: "execution.held" });
    const waits = await app.listPauses({});
    expect(waits.items.map((pause) => pause.target)).toContain("owner-tool-approval");
    expect(await app.cancelHeld({ executionId })).toMatchObject({ changed: 1 });

    expect((await app.listHeld({})).items).toHaveLength(0);
    expect((await pauseAt("asked-external-task")).status).toBe(PauseStatus.Cancelled);
  });
});
