/**
 * #1661 AC3: the Turn of a run an A2A task is not settled for is pinned: the task reads its state from it until it is terminal.
 */
import { describe, expect, it } from "vitest";
import { A2ATaskState, type A2ATaskRecord } from "../../src/infrastructure/a2a-task.repository.js";
import { unsettledTaskPin } from "../../src/infrastructure/a2a-task-pin.js";
import { asFixture } from "../helpers/as-fixture.js";

const pinOf = (state: A2ATaskState | undefined, asked: unknown[] = []) =>
  unsettledTaskPin({
    findById: (key) => {
      asked.push(key);
      return Promise.resolve(
        state === undefined ? undefined : asFixture<A2ATaskRecord>({ status: { state } }),
      );
    },
  });

describe("#1661 AC3: unsettledTaskPin", () => {
  it.each([
    A2ATaskState.Submitted,
    A2ATaskState.Working,
    A2ATaskState.InputRequired,
    A2ATaskState.AuthRequired,
    A2ATaskState.Unspecified,
  ])("AC3: a task that is %s pins its run's Turn", async (state) => {
    expect(await pinOf(state)({ tenantId: "default", rootExecutionId: "run-1" })).toBe(true);
  });

  it.each([
    A2ATaskState.Completed,
    A2ATaskState.Failed,
    A2ATaskState.Cancelled,
    A2ATaskState.Rejected,
  ])("AC3: a task that is %s holds its outcome itself: nothing is pinned", async (state) => {
    expect(await pinOf(state)({ tenantId: "default", rootExecutionId: "run-1" })).toBe(false);
  });

  it("AC3: a run with no task pins nothing, and the task is looked up by tenant and the run's id", async () => {
    const asked: unknown[] = [];

    const pinned = await pinOf(undefined, asked)({ tenantId: "acme", rootExecutionId: "run-9" });

    expect(pinned).toBe(false);
    expect(asked).toEqual([{ tenantId: "acme", taskId: "run-9" }]);
  });
});
