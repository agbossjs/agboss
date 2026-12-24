/**
 * #333: a child whose two branches wait — a child of its own that pauses twice, and a question — with both answered at the same
 * moment on two instances. One pass takes both answers: the question's branch is finished, the other waits again, and LangGraph
 * still lists the finished branch's interrupt, for its superstep has not ended. An earlier answer given again is not for that one
 * (`openInterruptsOf`), or the next answer is taken and the run waits for ever with nothing left to answer.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionStatus } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { usd } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  BranchesFarApplication,
  BranchesNearApplication,
  BranchesRootStart,
} from "./fixtures/nested-branches.fixture.js";
import {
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
      const waiting = async (): Promise<Record<string, string>> => {
        const pauses = await one
          .resolve(PausedExecutionRepository)
          .findAllByTenantIdAndRootExecutionId("default", executionId);
        const pending = pauses.filter((pause) => pause.status === PauseStatus.Pending);
        return Object.fromEntries(pending.map((pause) => [pause.target, pause.pauseId]));
      };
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
