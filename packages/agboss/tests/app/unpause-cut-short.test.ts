/**
 * #1341 — `app.pause` while one branch of a run works and the branch beside it waits for its answer: `app.unpause` brings the run
 * back to what it did, so the paused branch goes on although nobody may ever answer the other one.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionStatus, HoldReason, InterruptMode } from "../../src/index.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  BranchesFarApplication,
  BranchesNearApplication,
  BranchesRootStart,
  BranchesStart,
} from "./fixtures/nested-branches.fixture.js";
import {
  heldAt,
  nested,
  NestedFirstDto,
  NestedFirstInterpreter,
  NestedSecondDto,
  NestedSecondInterpreter,
  resetNested,
} from "./fixtures/nested-pauses.fixture.js";

sqliteFilePerTest();
beforeEach(resetNested);

/** The pauses of the run that wait now, by target. */
const waitingOn = async (app: TestApp, executionId: string): Promise<Record<string, string>> => {
  const pauses = await app
    .resolve(PausedExecutionRepository)
    .findAllByTenantIdAndRootExecutionId("default", executionId);
  const pending = pauses.filter((pause) => pause.status === PauseStatus.Pending);
  return Object.fromEntries(pending.map((pause) => [pause.target, pause.pauseId]));
};

const APPLICATIONS = [
  ["on any instance", BranchesFarApplication],
  ["in its parent's process", BranchesNearApplication],
] as const;
const STARTS = [
  ["a branch of a child", BranchesRootStart],
  ["a branch of the root", BranchesStart],
] as const;

describe.each(
  APPLICATIONS.flatMap(([where, application]) =>
    STARTS.map(([what, start]) => ({ what, where, application, start }) as const),
  ),
)("$what $where, paused at once beside a branch that waits", ({ application, start }) => {
  const test = testWith(application, { storage: "listed" });

  test("goes on after the unpause, without the other branch's answer", async ({
    app,
    mockModel,
    clock,
  }) => {
    mockModel(NestedFirstInterpreter).respondWith(() => replyWith(NestedFirstDto, { first: true }));
    mockModel(NestedSecondInterpreter).respondWith(() =>
      replyWith(NestedSecondDto, { second: false }),
    );
    const threadId = "unpause-cut-1";
    const { executionId } = await execute(app, start, { orderId: "o-1" }, { threadId });
    const first = await waitingOn(app, executionId);
    const held = heldAt("between");
    const answered = app
      .resume({ pauseId: String(first["nested-first-external-task"]), reply: "yes" })
      .catch((error: unknown) => error);
    await held.started;
    await app.pause(threadId, { mode: InterruptMode.Immediate });
    await passLive(clock, seconds(31));
    expect(await answered).toMatchObject({ isExternallyPaused: true });
    expect(Object.keys(await waitingOn(app, executionId))).toEqual(["side-external-task"]);

    await app.unpause(threadId);
    for (let look = 0; look < 3; look += 1) await passLive(clock, seconds(31));

    const next = await waitingOn(app, executionId);
    expect(Object.keys(next).sort()).toEqual(["nested-second-external-task", "side-external-task"]);
    expect(nested.effects).toEqual(["note", "between"]);
    await app.resume({ pauseId: String(next["side-external-task"]), decision: { side: true } });
    const ended = await app.resume({
      pauseId: String(next["nested-second-external-task"]),
      reply: "no",
    });
    expect(ended.status).toBe(ExecutionStatus.Finished);
    expect(nested.effects).toEqual(["note", "between", "done"]);
  });

  test("goes on after a hold on it is lifted too", async ({ app, mockModel, clock }) => {
    mockModel(NestedFirstInterpreter).respondWith(() => replyWith(NestedFirstDto, { first: true }));
    const threadId = "unpause-cut-2";
    const { executionId } = await execute(app, start, { orderId: "o-1" }, { threadId });
    const first = await waitingOn(app, executionId);
    const held = heldAt("between");
    const answered = app
      .resume({ pauseId: String(first["nested-first-external-task"]), reply: "yes" })
      .catch((error: unknown) => error);
    await held.started;
    await app.pause(threadId, { mode: InterruptMode.Immediate });
    await passLive(clock, seconds(31));
    await answered;
    const tree = { tenantId: "default", rootExecutionId: executionId };
    await app
      .resolve(ExecutionLeaseRepository)
      .raiseFrameworkHold(tree, { reason: HoldReason.NoCompatibleBuild });
    expect(await app.unpause(threadId)).toMatchObject({ isHeld: true });

    await app.liftHold({ executionId });
    for (let look = 0; look < 4; look += 1) await passLive(clock, seconds(31));

    expect(Object.keys(await waitingOn(app, executionId)).sort()).toEqual([
      "nested-second-external-task",
      "side-external-task",
    ]);
    expect(nested.effects).toEqual(["note", "between"]);
  });
});
