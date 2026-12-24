/**
 * #1614 AC4: the cancel of one execution tree by its root id (an A2A task's) reaches a root that waits in the durable queue:
 * its row is withdrawn, its record ends cancelled and says who asked, and the answer is that the tree ended.
 */
import { describe, expect } from "vitest";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  executionControlOf,
} from "../../src/app/execution-control.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith } from "../../src/testing/index.js";
import { JobSearchApplication, SearchStart } from "./fixtures/run-input.workflow.js";

const test = testWith(JobSearchApplication, { instances: [{ role: ExecutionRole.Ingress }] });

describe("#1614 AC4: cancelExecution of a queued root", () => {
  test("AC4: the row is withdrawn and the record ends cancelled for the asker, the outcome is Ended", async ({
    apps,
  }) => {
    const [ingress] = apps;
    if (ingress === undefined) throw new Error("an Ingress instance");
    await ingress.ready();
    const control = executionControlOf(ingress);
    if (control === undefined) throw new Error("the app has an execution control");
    const root = await ingress.enqueue(SearchStart, { text: "find", limit: 3 } as never, {
      ownerId: "owner-1",
    });

    const outcome = await control.cancelExecution({
      tenantId: "default",
      rootExecutionId: root.executionId,
      threadId: root.threadId,
      ownerId: "owner-1",
    });

    expect(outcome).toBe(ExecutionCancelOutcome.Ended);
    expect(
      await ingress
        .resolve(RootExecutionQueueRepository)
        .findByTenantIdAndExecutionId("default", root.executionId),
    ).toBeUndefined();
    const records = ingress.resolve(ExecutionRecordRepository);
    expect((await records.findByTenantIdAndRunId("default", root.executionId))?.status).toBe(
      "cancelled",
    );
    const history = await records.statusHistory("default", root.threadId);
    expect(history.at(-1)).toMatchObject({ toStatus: "cancelled", actor: "owner-1" });
  });

  test("a queued root is running to whoever asks where it is, with its thread or without", async ({
    apps,
  }) => {
    const [ingress] = apps;
    if (ingress === undefined) throw new Error("an Ingress instance");
    await ingress.ready();
    const control = executionControlOf(ingress);
    if (control === undefined) throw new Error("the app has an execution control");
    const root = await ingress.enqueue(SearchStart, { text: "find", limit: 3 } as never);
    const tree = { tenantId: "default", rootExecutionId: root.executionId };

    expect(await control.executionStateOf({ ...tree, threadId: root.threadId })).toEqual({
      status: DurableExecutionStatus.Running,
    });
    expect(await control.executionStateOf({ ...tree, threadId: undefined })).toEqual({
      status: DurableExecutionStatus.Running,
    });
    expect(
      await control.executionStateOf({
        ...tree,
        rootExecutionId: "never-queued",
        threadId: undefined,
      }),
    ).toEqual({
      status: DurableExecutionStatus.NotStarted,
    });
  });
});
