/**
 * #1892: an instance that died between the root's terminal record and the removal of the tree's children leaves their rows, and no
 * open pause to find the tree by. The recovery sweep pages the open children and finishes the end of each ended root under its
 * lease. Two instances on one SQLite file; the state the death leaves is planted through the stores.
 */
import { describe, expect } from "vitest";
import {
  ChildExecutionQueueRepository,
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
} from "../../src/index.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { NewTurn } from "../../src/turns/index.js";
import { seconds, usd } from "../../src/units/index.js";
import {
  SqliteRecoveryApplication,
  sqliteFilePerTest,
} from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();
const test = testWith(SqliteRecoveryApplication, { storage: "listed", instances: 2 });

const recordOf = (runId: string, workflow: string, status: NewTurn["status"]): NewTurn => ({
  ...{ runId, workflow, status, threadId: `thread-${runId}`, tenantId: "default" },
  ...{ task: "", replyWith: "", stopReason: "", route: [], steps: [], costUsd: usd(0) },
  ...{ promptVersion: "p", modelVersion: "m", replayOf: null },
  ...{ configVersion: "1.0.0", configHash: "h" },
});

/** The stores the instances share, and a root with a child another instance claimed. */
async function rigOf(apps: readonly TestApp[]) {
  for (const app of apps) await app.ready();
  const [app] = apps;
  if (app === undefined) throw new Error("two instances");
  const records = app.resolve(ExecutionRecordRepository);
  const queue = app.resolve(ChildExecutionQueueRepository);
  const workflow = "recovery-workflow";
  return {
    leases: app.resolve(ExecutionLeaseRepository),
    plant: async (root: string, status: NewTurn["status"] | undefined, isClaimed = true) => {
      if (status !== undefined) {
        const thread = { workflow, tenantId: "default", threadId: `thread-${root}` };
        await records.createThread({ ...thread, ownerId: undefined });
        await records.appendIfRunAbsent(recordOf(root, workflow, status));
      }
      const executionId = `child-of-${root}`;
      await queue.saveIfAbsent(queuedChild(executionId, { rootExecutionId: root }));
      if (isClaimed) await queue.claimFirstByStatusQueuedOrderByDepthDesc();
    },
    childOf: async (root: string) =>
      (await queue.findByTenantIdAndExecutionId("default", `child-of-${root}`))?.status,
  };
}

describe("#1892: the sweep finishes an ended tree that has no open pause", () => {
  test("the running and the queued child of an ended root are removed; a paused root's and an unknown root's stay", async ({
    apps,
    clock,
  }) => {
    const { plant, childOf } = await rigOf(apps);
    await plant("r-failed", "failed");
    await plant("r-cancelled", "cancelled");
    await plant("r-paused", "paused");
    await plant("r-elsewhere", undefined);
    await plant("r-answered", "answered", false);

    await clock.advance(seconds(31));

    expect(await childOf("r-failed")).toBeUndefined();
    expect(await childOf("r-cancelled")).toBeUndefined();
    expect(await childOf("r-answered")).toBeUndefined();
    expect(await childOf("r-paused")).toBe("running");
    expect(await childOf("r-elsewhere")).toBe("running");
  });

  test("an ended root whose lease another holds is left to its holder until the lease is free", async ({
    apps,
    clock,
  }) => {
    const { leases, plant, childOf } = await rigOf(apps);
    await plant("r-failed", "failed");
    await leases.acquire("default", "r-failed", seconds(100));

    await clock.advance(seconds(31));
    expect(await childOf("r-failed")).toBe("running");

    await clock.advance(seconds(131));
    expect(await childOf("r-failed")).toBeUndefined();
  });
});
