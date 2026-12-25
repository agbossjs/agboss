/**
 * #807 — an instance's control of its trees by id, on its own: a tree is handled by the workflow
 * whose records have its thread, an unknown thread by the first workflow; a fence claims through
 * the first workflow's reserved ids; an instance without a workflow is a bug.
 */
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { describe, expect, it } from "vitest";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  type ExecutionCancelRequest,
  type ExecutionTreeOfThread,
} from "../../src/app/execution-control.js";
import type { Turn } from "../../src/turns/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { executionStateOf, type ExecutionTreeParts } from "../../src/app/execution-trees.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import {
  executionIdsOf,
  IdGenerator,
  StoreClock,
  StoreTimeSource,
} from "../../src/infrastructure/clock.js";
import { reservedExecutionIdsOf } from "../../src/infrastructure/reserved-execution-ids.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { KeyTextRule } from "../../src/index.js";
import {
  instanceExecutionControlOf,
  runIdOf,
  treeControlOf,
  withReservedExecutionId,
  type ControlledWorkflow,
} from "../../src/app/tree-control.js";

/** A workflow of the test's: the threads it has, and what it was asked. */
function workflowOf(
  name: string,
  threads: readonly string[],
  asked: string[],
  known: { readonly queued?: string; readonly recorded?: string } = {},
): ControlledWorkflow {
  return {
    deps: {
      config: { name },
      turns: {
        hasThread: (workflow: string, tenantId: string, threadId: string) => {
          asked.push(`${name} has ${workflow} ${tenantId} ${threadId}`);
          return Promise.resolve(threads.includes(threadId));
        },
        findByTenantIdAndRunId: (tenantId: string, runId: string) => {
          asked.push(`${name} looks up ${tenantId} ${runId}`);
          return Promise.resolve(
            known.recorded === undefined
              ? undefined
              : asFixture<Turn>({ threadId: known.recorded }),
          );
        },
      },
    },
    control: {
      cancelExecution: (request: ExecutionCancelRequest) => {
        asked.push(`${name} cancels ${request.rootExecutionId} of ${String(request.threadId)}`);
        return Promise.resolve(ExecutionCancelOutcome.Requested);
      },
      executionStateOf: (tree: ExecutionTreeOfThread) => {
        asked.push(`${name} reads ${tree.rootExecutionId} of ${String(tree.threadId)}`);
        return Promise.resolve({ status: DurableExecutionStatus.Running });
      },
    },
    queuedWorkflowOf: ({ tenantId, rootExecutionId }) => {
      asked.push(`${name} looks for the row of ${tenantId} ${rootExecutionId}`);
      return Promise.resolve(known.queued);
    },
    reservedIds: {
      claim: (identity: { readonly executionId: string }) => {
        asked.push(`${name} claims ${identity.executionId}`);
        return Promise.resolve(true);
      },
      keep: (identity: { readonly executionId: string }) => Promise.resolve(identity.executionId),
    },
  };
}

const tree = (threadId: string) => ({ tenantId: "acme", rootExecutionId: "task-1", threadId });

describe("#807: an instance's trees by id", () => {
  it("a tree is its thread's workflow's; an unknown thread goes to the first", async () => {
    const asked: string[] = [];
    const control = instanceExecutionControlOf([
      workflowOf("a", ["t-a"], asked),
      workflowOf("b", ["t-b"], asked),
    ]);

    await control.cancelExecution(tree("t-b"));
    await control.executionStateOf(tree("t-new"));

    expect(asked).toEqual([
      "a has a acme t-b",
      "b has b acme t-b",
      "b cancels task-1 of t-b",
      "a has a acme t-new",
      "b has b acme t-new",
      "a looks for the row of acme task-1",
      "a reads task-1 of t-new",
    ]);
  });

  it("#1471: a tree asked for with no thread is its record's thread's; with no record it never started, and is the first's", async () => {
    const bare = { tenantId: "acme", rootExecutionId: "task-1", threadId: undefined };
    const asked: string[] = [];
    const known = instanceExecutionControlOf([
      workflowOf("a", ["t-a"], asked, { recorded: "t-b" }),
      workflowOf("b", ["t-b"], asked),
    ]);
    await known.cancelExecution(bare);
    await known.executionStateOf(bare);
    const found = ["a looks up acme task-1", "a has a acme t-b", "b has b acme t-b"];
    expect(asked).toEqual([
      ...[...found, "b cancels task-1 of t-b"],
      ...[...found, "b reads task-1 of t-b"],
    ]);

    asked.length = 0;
    const unknown = instanceExecutionControlOf([workflowOf("a", [], asked)]);
    await unknown.cancelExecution(bare);
    await unknown.executionStateOf(bare);
    expect(asked).toEqual([
      "a looks up acme task-1",
      "a cancels task-1 of undefined",
      "a looks up acme task-1",
      "a reads task-1 of undefined",
    ]);
  });

  it("#1471 x #1609: with no thread and no record, a root that waits in the queue is its row's workflow's", async () => {
    const asked: string[] = [];
    const control = instanceExecutionControlOf([
      workflowOf("a", [], asked, { queued: "b" }),
      workflowOf("b", [], asked),
    ]);

    await control.cancelExecution({
      tenantId: "acme",
      rootExecutionId: "task-1",
      threadId: undefined,
    });

    expect(asked).toEqual([
      "a looks up acme task-1",
      "a looks for the row of acme task-1",
      "b cancels task-1 of undefined",
    ]);
  });

  it("#1609: a root that waits in the queue with no thread yet is its row's workflow's", async () => {
    const asked: string[] = [];
    const control = instanceExecutionControlOf([
      workflowOf("a", [], asked, { queued: "b" }),
      workflowOf("b", [], asked),
    ]);

    await control.cancelExecution(tree("t-new"));

    expect(asked.slice(2)).toEqual([
      "a looks for the row of acme task-1",
      "b cancels task-1 of t-new",
    ]);
  });

  it("a fence claims through the first workflow's reserved ids", async () => {
    const asked: string[] = [];
    const control = instanceExecutionControlOf([
      workflowOf("a", [], asked),
      workflowOf("b", [], asked),
    ]);

    expect(await control.claimExecutionId({ executionId: "task-1", tenantId: "acme" })).toBe(true);
    expect(asked).toEqual(["a claims task-1"]);
  });

  it("reads the workflows as they are when called: built after the control is made", async () => {
    const asked: string[] = [];
    const workflows: ControlledWorkflow[] = [];
    const control = instanceExecutionControlOf(workflows);

    expect(() => control.claimExecutionId({ executionId: "t", tenantId: "acme" })).toThrow(
      "unreachable: an instance has a workflow once it is built",
    );
    workflows.push(workflowOf("a", [], asked));
    await control.claimExecutionId({ executionId: "t", tenantId: "acme" });

    expect(asked).toEqual(["a claims t"]);
  });
});

describe("#906: a tree read with a thread id that is no key names the rule", () => {
  it("ExecutionError.InvalidThreadId carries the rule it breaks", async () => {
    const read = executionStateOf({} as never, {
      tenantId: "acme",
      rootExecutionId: "root-1",
      threadId: "",
    });

    await expect(read).rejects.toMatchObject({ rule: KeyTextRule.Length });
  });
});

class FixedIds extends IdGenerator {
  newThreadId(): string {
    return "minted-thread";
  }

  newExecutionId(): string {
    return "minted-exec";
  }
}

describe("#1471: runIdOf records the root's owner and thread keys when claiming its execution id", () => {
  it.each([
    ["minted id", { ownerId: "u-1", threadId: "t-1" }, "minted-exec"],
    [
      "reserved id",
      withReservedExecutionId({ ownerId: "u-1", threadId: "t-1" }, "task-1"),
      "task-1",
    ],
  ] as const)(
    "forwards ownerId and threadId for a %s so owner and thread erasures find the tree",
    async (_kind, call, expectedId) => {
      const database = new InMemoryDatabase();
      const clock = new StoreClock(StoreTimeSource.Test, { now: () => new Date(0) });
      const context = applicationContextOf({
        name: "tree-control-test",
        version: "1.0.0",
        instanceId: "instance-1",
        startedAt: new Date(0),
        profiles: ["test"],
      });
      const leases = new InMemoryExecutionLeaseRepository(clock, context, database);
      const ids = new FixedIds();
      const minted = executionIdsOf(ids, leases);
      const reserved = reservedExecutionIdsOf(ids, leases);

      const claimed = await runIdOf(call, "acme", minted, reserved);

      expect(claimed).toBe(expectedId);
      await expect(runIdOf(call, "acme", minted, reserved)).rejects.toBeInstanceOf(
        ExecutionError.DuplicateExecutionId,
      );
      const expectedTree = {
        tenantId: "acme",
        rootExecutionId: expectedId,
        ownerId: "u-1",
        threadId: "t-1",
        isCancelRequested: false,
        isErased: false,
      };
      expect(
        await leases.treesOfScope(
          { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" },
          { limit: 10 },
        ),
      ).toEqual({ items: [expectedTree] });
      expect(
        await leases.treesOfScope(
          { kind: ErasureKind.Thread, tenantId: "acme", threadId: "t-1" },
          { limit: 10 },
        ),
      ).toEqual({ items: [expectedTree] });
    },
  );

  it("treeControlOf.queuedWorkflowOf returns the queued row's workflow name or undefined", async () => {
    const find = (tenantId: string, id: string) =>
      Promise.resolve(
        tenantId === "acme" && id === "queued-1" ? { workflow: "orders-workflow" } : undefined,
      );
    const tc = treeControlOf(
      {
        idGenerator: new FixedIds(),
        executionLeases: new InMemoryExecutionLeaseRepository(
          new StoreClock(StoreTimeSource.Test, { now: () => new Date(0) }),
          applicationContextOf({
            name: "tree-control-test",
            version: "1.0.0",
            instanceId: "instance-1",
            startedAt: new Date(0),
            profiles: ["test"],
          }),
          new InMemoryDatabase(),
        ),
      },
      asFixture<ExecutionTreeParts>({ rootQueue: { findByTenantIdAndExecutionId: find } }),
    );

    expect(await tc.queuedWorkflowOf({ tenantId: "acme", rootExecutionId: "queued-1" })).toBe(
      "orders-workflow",
    );
    expect(await tc.queuedWorkflowOf({ tenantId: "acme", rootExecutionId: "missing" })).toBe(
      undefined,
    );
  });
});
