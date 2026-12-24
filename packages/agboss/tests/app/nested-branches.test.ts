/**
 * #333: a child whose two branches wait — a child of its own that pauses twice, and a question — with both answered at the same
 * moment on two instances. One pass takes both answers: the question's branch is finished, the other waits again, and LangGraph
 * still lists the finished branch's interrupt, for its superstep has not ended. An earlier answer given again is not for that one
 * (`openInterruptsOf`), or the next answer is taken and the run waits for ever with nothing left to answer. And an instance that goes
 * away after one branch took its answer: the next one continues that branch, whether or not the other is ever answered (`hasCutShort`).
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionStatus } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds, usd } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  BranchesFarApplication,
  BranchesNearApplication,
  BranchesRootStart,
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

/** Each instance records its answer, then holds until both are recorded: neither moves the tree with one of them. */
function answersMeet(apps: readonly TestApp[]): void {
  let missing = apps.length;
  let meet = (): void => undefined;
  const met = new Promise<void>((resolve) => {
    meet = resolve;
  });
  for (const app of apps) {
    const pauses = app.resolve(PausedExecutionRepository);
    const resolve = pauses.resolveByTenantIdAndPauseId.bind(pauses);
    vi.spyOn(pauses, "resolveByTenantIdAndPauseId").mockImplementationOnce(async (...args) => {
      const recorded = await resolve(...args);
      missing -= 1;
      if (missing === 0) meet();
      await met;
      return recorded;
    });
  }
}

/** The pauses of the run that wait now, by target. */
const waitingOn = async (app: TestApp, executionId: string): Promise<Record<string, string>> => {
  const pauses = await app
    .resolve(PausedExecutionRepository)
    .findAllByTenantIdAndRootExecutionId("default", executionId);
  const pending = pauses.filter((pause) => pause.status === PauseStatus.Pending);
  return Object.fromEntries(pending.map((pause) => [pause.target, pause.pauseId]));
};

describe.each([
  ["on any instance", BranchesFarApplication],
  ["in its parent's process", BranchesNearApplication],
])(
  "#333: two branches of a child %s, answered at the same moment on two instances",
  (_, application) => {
    const test = testWith(application, { storage: "listed", instances: 2 });

    test("the branch that waits again takes its next answer, and the run ends", async ({
      apps,
      mockModel,
    }) => {
      mockModel(NestedFirstInterpreter).respondWith(() =>
        replyWith(NestedFirstDto, { first: true }, { cost: usd(0.02) }),
      );
      mockModel(NestedSecondInterpreter).respondWith(() =>
        replyWith(NestedSecondDto, { second: false }, { cost: usd(0.03) }),
      );
      const [one, two] = apps as [TestApp, TestApp];
      await one.ready();
      await two.ready();
      const { executionId } = await execute(
        one,
        BranchesRootStart,
        { orderId: "o-1" },
        { threadId: "branches-1" },
      );
      const waiting = () => waitingOn(one, executionId);
      const both = await waiting();
      expect(Object.keys(both).sort()).toEqual([
        "nested-first-external-task",
        "side-external-task",
      ]);

      answersMeet([one, two]);
      await Promise.all([
        one.resume({ pauseId: String(both["nested-first-external-task"]), reply: "yes" }),
        two.resume({ pauseId: String(both["side-external-task"]), decision: { side: true } }),
      ]);

      const next = await waiting();
      expect(Object.keys(next)).toEqual(["nested-second-external-task"]);
      expect(nested.effects).toEqual(["note", "between"]);
      const ended = await one.resume({
        pauseId: String(next["nested-second-external-task"]),
        reply: "no",
      });

      expect(ended.status).toBe(ExecutionStatus.Finished);
      expect(await waiting()).toEqual({});
      expect(nested.effects).toEqual(["note", "between", "done"]);
    });
  },
);

describe.each([
  ["on any instance", BranchesFarApplication],
  ["in its parent's process", BranchesNearApplication],
])("a branch of a child %s, cut short beside a branch that waits", (_, application) => {
  const test = testWith(application, { storage: "listed", instances: 2 });

  test("goes on at the next instance, without the other branch's answer", async ({
    apps,
    mockModel,
    clock,
  }) => {
    mockModel(NestedFirstInterpreter).respondWith(() => replyWith(NestedFirstDto, { first: true }));
    mockModel(NestedSecondInterpreter).respondWith(() =>
      replyWith(NestedSecondDto, { second: false }),
    );
    const [one, two] = apps as [TestApp, TestApp];
    await one.ready();
    await two.ready();
    const { executionId } = await execute(
      one,
      BranchesRootStart,
      { orderId: "o-1" },
      { threadId: "branches-2" },
    );
    const first = await waitingOn(one, executionId);

    // the second instance takes the first answer and goes away while the step after it runs
    const held = heldAt("between");
    const lost = two
      .resume({ pauseId: String(first["nested-first-external-task"]), reply: "yes" })
      .catch((error: unknown) => error);
    await held.started;
    const closing = two.close({ timeout: seconds(5) });
    await clock.advance(seconds(5));
    await closing;
    held.letGo();
    expect(await lost).toMatchObject({ name: "ApplicationStoppingError" });
    expect(nested.effects).toEqual(["note"]);

    for (let look = 0; look < 4; look += 1) await passLive(clock, seconds(31));

    const next = await waitingOn(one, executionId);
    expect(Object.keys(next).sort()).toEqual(["nested-second-external-task", "side-external-task"]);
    expect(nested.effects).toEqual(["note", "between"]);

    await one.resume({ pauseId: String(next["side-external-task"]), decision: { side: true } });
    const ended = await one.resume({
      pauseId: String(next["nested-second-external-task"]),
      reply: "no",
    });
    expect(ended.status).toBe(ExecutionStatus.Finished);
    expect(nested.effects).toEqual(["note", "between", "done"]);
  });
});
