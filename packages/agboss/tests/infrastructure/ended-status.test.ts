import { describe, expect, it } from "vitest";
import { isEndedStatus } from "../../src/infrastructure/ended-status.js";
import { endedTreeOf } from "../../src/infrastructure/ended-tree.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";

/** Whether a root's record says that its tree is over: one answer for the sweeps, the orphan look and a child's watch. */
const { Running, Paused, Queued } = ExecutionRecordStatus;
const LIVE: readonly ExecutionRecordStatus[] = [Running, Paused, Queued];

describe("#1609: the statuses of a tree that is over", () => {
  it.each(Object.values(ExecutionRecordStatus))("%s: the same for every reader", async (status) => {
    const isOver = !LIVE.includes(status);
    const findByTenantIdAndRunId = () => Promise.resolve({ status } as never);

    expect(isEndedStatus(status)).toBe(isOver);
    expect(
      await endedTreeOf({ findByTenantIdAndRunId })({ tenantId: "t", rootExecutionId: "r" }),
    ).toBe(isOver);
  });
});
