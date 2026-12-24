/**
 * #1471 (Decision 25, #1472) — a write of a payload-writing store whose tree was erased is refused by the store itself,
 * in its own write: `ExecutionError.Erased`, nothing kept. On the in-memory and the SQLite stores: a history row, a
 * queued child, a key of the tree's shared state, a checkpoint and a checkpoint's writes. Another tree and another tenant
 * are written as before.
 */
import { emptyCheckpoint } from "../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryCheckpointSaver } from "../../src/infrastructure/in-memory-checkpoint-saver.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteExecutionHistoryRepository } from "../../src/infrastructure/sqlite/sqlite-execution-history.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionTreeRepository } from "../../src/infrastructure/sqlite/sqlite-execution-tree.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

interface Stack {
  readonly leases: InMemoryExecutionLeaseRepository | SqliteExecutionLeaseRepository;
  readonly history: InMemoryExecutionHistoryRepository | SqliteExecutionHistoryRepository;
  readonly queue: InMemoryChildExecutionQueueRepository | SqliteChildExecutionQueueRepository;
  readonly trees: InMemoryExecutionTreeRepository | SqliteExecutionTreeRepository;
  readonly checkpoints: InMemoryCheckpointSaver | SqliteCheckpointSaver;
  /** What the erasure of a scope does to the checkpoints, as the engine asks it (the SQLite file's rows go with the thread's). */
  readonly eraseCheckpoints: (scope: ErasureScope, roots: readonly string[]) => Promise<void>;
}

const context = applicationContextOf({
  name: "late-application",
  version: "1.0.0",
  instanceId: "i-1",
  startedAt: new Date(0),
  profiles: ["test"],
});

function inMemoryStack(): Stack {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const checkpoints = new InMemoryCheckpointSaver();
  return {
    leases: new InMemoryExecutionLeaseRepository(storeClockOf(clock), context, database),
    history: new InMemoryExecutionHistoryRepository(database),
    queue: new InMemoryChildExecutionQueueRepository(clock, context, database),
    trees: new InMemoryExecutionTreeRepository(database),
    checkpoints,
    eraseCheckpoints: async (scope, roots) => {
      await checkpoints.eraseData({ scope, keys: () => Promise.resolve({ roots, threads: [] }) });
    },
  };
}

function sqliteStack(): Stack {
  const clock = new VirtualClock();
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  return {
    leases: new SqliteExecutionLeaseRepository(
      connection,
      storeClockOf(clock),
      applicationOn(path),
    ),
    history: new SqliteExecutionHistoryRepository(connection),
    queue: new SqliteChildExecutionQueueRepository(connection, clock, applicationOn(path)),
    trees: new SqliteExecutionTreeRepository(connection),
    checkpoints: new SqliteCheckpointSaver(connection),
    eraseCheckpoints: () => Promise.resolve(),
  };
}

const configOf = (tenantId: string, root: string, checkpointId: string) => ({
  configurable: {
    thread_id: root,
    checkpoint_ns: "",
    tenant_id: tenantId,
    root_execution_id: root,
    checkpoint_id: checkpointId,
  },
});

const checkpointOf = (id: string) => ({
  ...emptyCheckpoint(),
  id,
  channel_values: { messages: ["late"] },
  channel_versions: { messages: 1 },
});

/** The refusal's facts: the tree, the writer and the lease scope it names — never a value. */
const refusalOf = (tenantId: string, root: string, writer: string) => ({
  code: "execution.erased",
  details: expect.objectContaining({
    scopeKey: "write",
    tenantId,
    rootExecutionId: root,
    leaseExecutionId: root,
    token: 0,
    effect: writer,
  }),
});

const claim = (stack: Stack, tenantId: string, root: string) =>
  stack.leases.claimExecutionId({
    executionId: root,
    tenantId,
    ownerId: "u-1",
    threadId: `t-${root}`,
  });

describe.each([
  ["in-memory", inMemoryStack],
  ["SQLite", sqliteStack],
] as const)("#1471: the writes of a tree that was erased (%s)", (_name, make) => {
  const erased = async (stack: Stack) => {
    await claim(stack, "acme", "r-1");
    await claim(stack, "acme", "r-2");
    await claim(stack, "other", "r-1");
    await stack.leases.markErased({ tenantId: "acme", rootExecutionId: "r-1" });
    await stack.eraseCheckpoints({ kind: ErasureKind.Tenant, tenantId: "acme" }, ["r-1"]);
  };

  it("refuses a history row, and keeps no row of it", async () => {
    const stack = make();
    await erased(stack);
    const row = (tenantId: string, root: string) =>
      recordOf(`h-${tenantId}-${root}`, { tenantId, rootExecutionId: root });
    await expect(stack.history.save(row("acme", "r-1"))).rejects.toMatchObject(
      refusalOf("acme", "r-1", "saveExecutionHistory"),
    );
    expect(await stack.history.findByTenantIdAndExecutionId("acme", "h-acme-r-1")).toBeUndefined();
    await stack.history.save(row("acme", "r-2"));
    await stack.history.save(row("other", "r-1"));
    expect(await stack.history.findByTenantIdAndExecutionId("acme", "h-acme-r-2")).toBeDefined();
    expect(await stack.history.findByTenantIdAndExecutionId("other", "h-other-r-1")).toBeDefined();
  });

  it("refuses a queued child, and keeps none", async () => {
    const stack = make();
    await erased(stack);
    const child = (tenantId: string, root: string) =>
      queuedChild(`c-${tenantId}-${root}`, { tenantId, rootExecutionId: root });
    await expect(stack.queue.saveIfAbsent(child("acme", "r-1"))).rejects.toMatchObject(
      refusalOf("acme", "r-1", "saveQueuedChild"),
    );
    expect(await stack.queue.findByTenantIdAndExecutionId("acme", "c-acme-r-1")).toBeUndefined();
    expect(await stack.queue.saveIfAbsent(child("acme", "r-2"))).toBe(true);
    expect(await stack.queue.saveIfAbsent(child("other", "r-1"))).toBe(true);
  });

  it("refuses a key of the tree's shared state, and keeps none", async () => {
    const stack = make();
    await erased(stack);
    const tree = (tenantId: string, root: string) => ({ tenantId, rootExecutionId: root });
    await expect(
      stack.trees.saveIfAbsentInTree(tree("acme", "r-1"), "k", "late"),
    ).rejects.toMatchObject(refusalOf("acme", "r-1", "saveInTree"));
    expect(await stack.trees.findByIdInTree(tree("acme", "r-1"), "k")).toBeUndefined();
    expect(await stack.trees.saveIfAbsentInTree(tree("acme", "r-2"), "k", "a")).toBe(true);
    expect(await stack.trees.saveIfAbsentInTree(tree("other", "r-1"), "k", "b")).toBe(true);
  });

  // an execution id is claimed once across tenants, so another tenant's tree never shares the id of an erased one
  it("refuses a checkpoint and a checkpoint's writes, and keeps neither", async () => {
    const stack = make();
    await erased(stack);
    await expect(
      stack.checkpoints.put(configOf("acme", "r-1", "late"), checkpointOf("late"), {
        source: "loop",
        step: 2,
        parents: {},
      }),
    ).rejects.toMatchObject(refusalOf("acme", "r-1", "putCheckpoint"));
    await expect(
      stack.checkpoints.putWrites(configOf("acme", "r-1", "late"), [["messages", "late"]], "task"),
    ).rejects.toMatchObject(refusalOf("acme", "r-1", "putCheckpointWrites"));
    expect(await stack.checkpoints.getTuple(configOf("acme", "r-1", "late"))).toBeUndefined();
    await stack.checkpoints.put(configOf("acme", "r-2", "ok"), checkpointOf("ok"), {
      source: "loop",
      step: 1,
      parents: {},
    });
    await stack.checkpoints.putWrites(configOf("acme", "r-2", "ok"), [["messages", "ok"]], "task");
    await stack.checkpoints.put(configOf("other", "r-3", "ok"), checkpointOf("ok"), {
      source: "loop",
      step: 1,
      parents: {},
    });
    expect(await stack.checkpoints.getTuple(configOf("acme", "r-2", "ok"))).toBeDefined();
  });

  it("is the same refusal the fenced effects give: ExecutionError.Erased", async () => {
    const stack = make();
    await erased(stack);
    const refused = await stack.trees
      .saveIfAbsentInTree({ tenantId: "acme", rootExecutionId: "r-1" }, "k", "x")
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ExecutionError.Erased);
  });
});
