import { expect } from "vitest";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { ContractCase } from "./define.js";
import { queuedChild as child } from "./queued-child.js";

/** #1850: a tree that ends reads the rows it still has, wherever its children run. */
export const QUEUE_TREE_CASE: ContractCase<ChildExecutionQueueRepository> = {
  name: "every row of a tree is read by any instance, in any status, at any depth: no other tree's or tenant's (#1850)",
  run: async ({ first, second }) => {
    const rowsOf = async (tenantId: string, rootExecutionId: string) =>
      (await second.findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId))
        .map(({ executionId, status, instanceId }) => ({ executionId, status, instanceId }))
        .sort((one, other) => one.executionId.localeCompare(other.executionId));
    const { Answered, Queued, Running } = ExecutionRecordStatus;
    await first.saveIfAbsent(child("c-1", { depth: 4 }));
    await first.saveIfAbsent(child("c-2", { depth: 3, parentExecutionId: "c-1" }));
    await first.saveIfAbsent(child("c-3"));
    await first.saveIfAbsent(child("c-4", { depth: 1, rootExecutionId: "root-2" }));
    await first.saveIfAbsent(child("c-5", { depth: 1, tenantId: "acme" }));
    await first.claimFirstByStatusQueuedOrderByDepthDesc();
    await first.claimFirstByStatusQueuedOrderByDepthDesc();
    await first.completeByTenantIdAndExecutionId("default", "c-1", { status: Answered });

    // read at once by another instance: what was claimed and completed is seen, never an older state of it
    expect(await rowsOf("default", "root-1")).toEqual([
      { executionId: "c-1", status: Answered, instanceId: "instance-1" },
      { executionId: "c-2", status: Running, instanceId: "instance-1" },
      { executionId: "c-3", status: Queued, instanceId: undefined },
    ]);
    expect((await rowsOf("acme", "root-1")).map((row) => row.executionId)).toEqual(["c-5"]);
    expect(await rowsOf("acme", "root-2")).toEqual([]);
  },
};
