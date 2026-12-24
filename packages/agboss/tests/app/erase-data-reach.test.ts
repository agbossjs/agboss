/**
 * #1471 (ADR-0037), the security review of part 1 — what a selector reaches. A tree whose claim carried no owner
 * or thread is reached through the record store's thread and execution tables; a thread of the owner that no tree
 * carries is erased with the owner; a tree no key reaches is reported, never silently dropped; a row keyed by a
 * CHILD execution id goes with its root's tree.
 */
import { describe, expect } from "vitest";
import { CostReport } from "../../src/finops/usage.js";
import { bareRecordOf, ComponentKind } from "../../src/flow/runtime/records.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import {
  ExecutionHistoryRepository,
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../src/infrastructure/execution-history.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { testWith } from "../../src/testing/index.js";
import { usd, type Milliseconds } from "../../src/units/index.js";
import type { NewTurn } from "../../src/turns/types.js";
import { SqliteCheckoutApplication } from "../infrastructure/sqlite/fixtures/checkout.application.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { CheckoutApplication } from "./fixtures/run-context.workflow.js";
import { erasedOn } from "../helpers/erased.js";

sqliteFilePerTest();

const applications = [
  ["in memory", testWith(CheckoutApplication, { storage: "listed" })],
  ["on SQLite", testWith(SqliteCheckoutApplication, { storage: "listed" })],
] as const;

const WORKFLOW = "checkout-workflow";
/** The hand-made turns have no finish the engine could read: their drain is not waited for. */
const ABANDON = { abandonUndo: true, undoDrainTimeout: 0 as Milliseconds };

const turn = (threadId: string, runId: string): NewTurn => ({
  runId,
  threadId,
  tenantId: "default",
  workflow: WORKFLOW,
  task: "task",
  replyWith: "reply",
  status: "answered",
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0.01),
  promptVersion: "p1",
  modelVersion: "m1",
  replayOf: null,
  configVersion: null,
  configHash: null,
});

const historyOf = (
  executionId: string,
  rootExecutionId: string,
  threadId: string,
): ExecutionHistoryRecord => ({
  path: [],
  scope: [],
  outdatedValues: [],
  spend: CostReport.fromUsage([]),
  children: [],
  pauses: [],
  compensations: [],
  toolCalls: [],
  retrievals: [],
  steps: [],
  feedback: [],
  anomalies: [],
  executionId,
  rootExecutionId,
  threadId,
  tenantId: "default",
  application: { name: "x", version: "1.0.0", instanceId: "i-1" },
  workflow: { name: WORKFLOW, version: "1.0.0", startedVersion: "1.0.0", configHash: "c" },
  status: ExecutionHistoryStatus.Finished,
  startedAt: new Date(Date.UTC(2026, 0, 5, 9, 0, 0)).toISOString(),
  start: bareRecordOf("checkout-start", ComponentKind.WorkflowStart),
  input: { text: "hi" },
  contexts: { tenant: { tenantId: "default" }, execution: {} },
});

describe.each(applications)("#1471 review: what a selector reaches, %s", (_name, test) => {
  test("a tree claimed with no keys, whose thread the records know, is erased by its owner", async ({
    app,
  }) => {
    await app.ready();
    const records = app.resolve(ExecutionRecordRepository);
    const leases = app.resolve(ExecutionLeaseRepository);
    await records.createThread({
      workflow: WORKFLOW,
      tenantId: "default",
      threadId: "t-9",
      ownerId: "u-9",
    });
    await records.append(turn("t-9", "run-9"));
    await leases.claimExecutionId({ executionId: "run-9", tenantId: "default" });

    const report = await erasedOn(app, { ownerId: "u-9" }, ABANDON);

    expect(report.trees.total).toBe(1);
    expect(await records.lastTurns("default", "t-9", 5)).toStrictEqual([]);
    const trees = await leases.treesOfScope(
      { kind: ErasureKind.Tenant, tenantId: "default" },
      { limit: 10 },
    );
    expect(trees.items).toMatchObject([
      { rootExecutionId: "run-9", isErased: true, ownerId: "u-9", threadId: "t-9" },
    ]);
  });

  test("the same tree is erased by its thread", async ({ app }) => {
    await app.ready();
    const records = app.resolve(ExecutionRecordRepository);
    const leases = app.resolve(ExecutionLeaseRepository);
    await records.createThread({ workflow: WORKFLOW, tenantId: "default", threadId: "t-9" });
    await records.append(turn("t-9", "run-9"));
    await leases.claimExecutionId({ executionId: "run-9", tenantId: "default" });

    const report = await erasedOn(app, { threadId: "t-9" }, ABANDON);

    expect(report.trees.total).toBe(1);
    expect(await records.lastTurns("default", "t-9", 5)).toStrictEqual([]);
    expect(await records.hasThread(WORKFLOW, "default", "t-9")).toBe(false);
  });

  test("a thread of the owner that no tree carries is erased with the owner, another owner's is not", async ({
    app,
  }) => {
    await app.ready();
    const records = app.resolve(ExecutionRecordRepository);
    for (const [threadId, ownerId] of [
      ["t-7", "u-9"],
      ["t-8", "u-8"],
    ] as const) {
      await records.createThread({ workflow: WORKFLOW, tenantId: "default", threadId, ownerId });
      await records.append(turn(threadId, `run-${threadId}`));
    }

    await erasedOn(app, { ownerId: "u-9" }, ABANDON);

    expect(await records.hasThread(WORKFLOW, "default", "t-7")).toBe(false);
    expect(await records.lastTurns("default", "t-7", 5)).toStrictEqual([]);
    expect(await records.hasThread(WORKFLOW, "default", "t-8")).toBe(true);
    expect((await records.lastTurns("default", "t-8", 5)).length).toBe(1);
  });

  test("a tree no key reaches is counted as not selected, and kept", async ({ app }) => {
    await app.ready();
    const leases = app.resolve(ExecutionLeaseRepository);
    await leases.claimExecutionId({ executionId: "lonely", tenantId: "default" });
    await leases.claimExecutionId({
      executionId: "keyed",
      tenantId: "default",
      ownerId: "u-1",
      threadId: "t-1",
    });

    const report = await erasedOn(app, { ownerId: "u-1" });

    expect(report.trees).toMatchObject({ total: 1, notSelected: 1 });
    expect(report.notices.join(" ")).toContain("neither");
    const trees = await leases.treesOfScope(
      { kind: ErasureKind.Tenant, tenantId: "default" },
      { limit: 10 },
    );
    expect(trees.items.find((tree) => tree.rootExecutionId === "lonely")?.isErased).toBe(false);
  });

  test("a row keyed by a child's execution id goes with its root's owner", async ({ app }) => {
    await app.ready();
    const leases = app.resolve(ExecutionLeaseRepository);
    const history = app.resolve(ExecutionHistoryRepository);
    await leases.claimExecutionId({
      executionId: "root-1",
      tenantId: "default",
      ownerId: "u-1",
      threadId: "t-1",
    });
    await leases.claimExecutionId({
      executionId: "child-1",
      tenantId: "default",
      rootExecutionId: "root-1",
    });
    await leases.claimExecutionId({
      executionId: "root-2",
      tenantId: "default",
      ownerId: "u-2",
      threadId: "t-2",
    });
    await leases.claimExecutionId({
      executionId: "child-2",
      tenantId: "default",
      rootExecutionId: "root-2",
    });
    // the rows sit under threads of their own: only the execution id reaches them
    await history.save(historyOf("child-1", "root-1", "thread-of-child-1"));
    await history.save(historyOf("child-2", "root-2", "thread-of-child-2"));

    await erasedOn(app, { ownerId: "u-1" });

    expect(await history.findAllByExecutionId("child-1")).toStrictEqual([]);
    expect(await history.findAllByExecutionId("child-2")).toHaveLength(1);
  });

  test("a swept thread's owner tombstone goes with its owner, and the thread id is free again", async ({
    app,
  }) => {
    await app.ready();
    const records = app.resolve(ExecutionRecordRepository);
    await records.createThread({
      workflow: WORKFLOW,
      tenantId: "default",
      threadId: "t-swept",
      ownerId: "u-9",
    });
    await records.append(turn("t-swept", "run-swept"));
    // the idle sweep removes the thread's records and leaves its owner's tombstone
    const swept = await records.deleteIdleThreads(
      new Map([[WORKFLOW, new Date("2100-01-01T00:00:00Z")]]),
      () => Promise.resolve(true),
    );
    expect(swept).toBe(1);
    expect(await records.threadOwner(WORKFLOW, "default", "t-swept")).toMatchObject({
      owner: "u-9",
      isSwept: true,
    });

    await erasedOn(app, { ownerId: "u-9" }, ABANDON);

    expect(await records.threadOwner(WORKFLOW, "default", "t-swept")).toBeUndefined();
    await expect(
      records.createThread({
        workflow: WORKFLOW,
        tenantId: "default",
        threadId: "t-swept",
        ownerId: "someone-else",
      }),
    ).resolves.toBe("t-swept");
  });

  test("a thread of B that A's claim names is not B's data to A's erasure, and the claim is refused on SQLite", async ({
    app,
  }) => {
    await app.ready();
    const records = app.resolve(ExecutionRecordRepository);
    const leases = app.resolve(ExecutionLeaseRepository);
    for (const [threadId, ownerId] of [
      ["t-a", "u-a"],
      ["t-b", "u-b"],
    ] as const) {
      await records.createThread({ workflow: WORKFLOW, tenantId: "default", threadId, ownerId });
      await records.append(turn(threadId, `run-${threadId}`));
    }
    // A's tree names B's thread on its fence row (refused where the records share the file)
    const claimed = await leases
      .claimExecutionId({
        executionId: "run-x",
        tenantId: "default",
        ownerId: "u-a",
        threadId: "t-b",
      })
      .catch((error: unknown) => error);
    if (claimed instanceof Error)
      expect(claimed).toMatchObject({ name: expect.stringContaining("ThreadOwnerMismatch") });

    await erasedOn(app, { ownerId: "u-a" }, ABANDON);

    expect(await records.hasThread(WORKFLOW, "default", "t-a")).toBe(false);
    expect(await records.hasThread(WORKFLOW, "default", "t-b")).toBe(true);
    expect((await records.lastTurns("default", "t-b", 5)).length).toBe(1);
  });
});
