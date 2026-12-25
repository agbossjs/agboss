import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { ChildExecutionQueueRepository } from "../../../src/index.js";
import { seconds } from "../../../src/units/index.js";
import { settle } from "../../app/fixtures/fence-takeover.js";
import { until } from "../../helpers/until.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { testWith } from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import {
  RemoteChildrenApplication,
  RemoteChecksWorkflowFinish,
  RemoteItemsWorkflowStart,
  RemoteOneWorkflowStart,
  remoteLog,
  resetRemoteLog,
} from "./fixtures/remote-children.workflow.js";

const test = testWith(RemoteChildrenApplication);

beforeEach(resetRemoteLog);
afterEach(() => {
  vi.restoreAllMocks();
});

describe("#333 PR 2: a child on any instance, one instance", () => {
  test("per item: each child is queued, claimed and run here; the join has every result", async ({
    app,
  }) => {
    const queued = vi.spyOn(InMemoryChildExecutionQueueRepository.prototype, "saveIfAbsent");
    const items = ["a", "b", "c"].map((name) => ({ name, delay: 0, outcome: "ok" }));

    const result = await execute(app, RemoteItemsWorkflowStart, items);

    expect(queued.mock.calls.map(([child]) => child.workflow)).toEqual([
      "remote-item-workflow",
      "remote-item-workflow",
      "remote-item-workflow",
    ]);
    expect(result).toFinishWith(RemoteChecksWorkflowFinish, { text: "a, b, c" });
    expect(remoteLog.readings.map((reading) => reading.depth)).toEqual([2, 2, 2]);
  });

  test("once: the child's context is its tree's", async ({ app }) => {
    const result = await execute(app, RemoteOneWorkflowStart, {
      name: "a",
      delay: 0,
      outcome: "ok",
    });

    expect(result.output).toEqual({ name: "a" });
    expect(remoteLog.readings).toMatchObject([
      {
        item: "a",
        parentExecutionId: result.executionId,
        rootExecutionId: result.executionId,
        depth: 2,
        rootWorkflow: "remote-one-workflow",
        threadId: result.threadId,
      },
    ]);
  });

  test("a child nobody claims waits until the execution's deadline, and is withdrawn (#1897)", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const queue = app.resolve(ChildExecutionQueueRepository);
    vi.spyOn(queue, "claimFirstByStatusQueuedOrderByDepthDesc").mockResolvedValue(undefined);
    const saved = vi.spyOn(queue, "saveIfAbsent");
    const withdrawn = vi.spyOn(queue, "withdrawByTenantIdAndExecutionIdIfQueued");
    const item = { name: "a", delay: 0, outcome: "ok" };
    const call = execute(app, RemoteOneWorkflowStart, item, { deadline: seconds(300) });
    const ended = call.then(
      () => undefined,
      (error: unknown) => error,
    );
    await until(() => saved.mock.calls.length > 0, "the child is queued");
    // second by second: a holder that renews nothing for 298 s has lost its tree, and gives up nothing of it
    const pass = async (count: number): Promise<void> => {
      for (let second = 0; second < count; second += 1) {
        await clock.advance(seconds(1));
        await settle();
      }
    };
    await pass(298);
    expect(withdrawn).not.toHaveBeenCalled();
    await pass(3);

    expect(await ended).toBeInstanceOf(LimitError.Deadline);
    expect(await withdrawn.mock.results[0]?.value).toBe(true);
    expect(remoteLog.readings).toEqual([]);
  });

  test("a failed child without a handler fails the execution: its error's name and message as the cause", async ({
    app,
  }) => {
    const call = execute(app, RemoteOneWorkflowStart, { name: "x", delay: 0, outcome: "fail" });

    const error: unknown = await call.catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(StepError.Child);
    expect(error).toMatchObject({
      workflow: { name: "remote-item-workflow" },
      cause: {
        name: "StepError.Action",
        code: "step.action",
        cause: {
          name: "ItemFailedError",
          message: "x cannot be checked",
          code: "test.item-failed",
        },
      },
    });
  });
});
