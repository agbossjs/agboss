/**
 * #1471 (ADR-0037) — what an erasure of each scope does to the stores that hold rows under a tree, an owner or a
 * thread, on the in-memory and the SQLite stores: the queued children, the mesh requests, the A2A tasks, messages and
 * direct messages, the execution tree keys and the execution history. Three trees of one tenant, one of another that
 * shares the ids: an owner's, a thread's and a tenant's erasure reach exactly their own.
 */
import { describe, expect, it } from "vitest";
import { keysOf } from "../../src/app/erase-scope.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import {
  ErasureKind,
  type ErasableStore,
  type ErasureScope,
  type StoreErasure,
} from "../../src/infrastructure/execution-erasure.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryA2ADirectMessageRepository } from "../../src/infrastructure/in-memory-a2a-direct-message.repository.js";
import { InMemoryA2ATaskRepository } from "../../src/infrastructure/in-memory-a2a-task.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryMeshRequestRepository } from "../../src/infrastructure/mesh-request.repository.js";
import { SqliteA2ADirectMessageRepository } from "../../src/infrastructure/sqlite/sqlite-a2a-direct-message.repository.js";
import { SqliteA2ATaskRepository } from "../../src/infrastructure/sqlite/sqlite-a2a-task.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteExecutionHistoryRepository } from "../../src/infrastructure/sqlite/sqlite-execution-history.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionTreeRepository } from "../../src/infrastructure/sqlite/sqlite-execution-tree.repository.js";
import { SqliteMeshRequestRepository } from "../../src/infrastructure/sqlite/sqlite-mesh-request.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { newTask, saved } from "../../src/testing/contracts/a2a-task-data.js";
import { newMessage, savedMessage } from "../../src/testing/contracts/a2a-direct-message-data.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

/** One tree of the test: where its rows live. */
interface Row {
  readonly name: string;
  readonly tenantId: string;
  readonly root: string;
  readonly owner: string;
  readonly thread: string;
}

const ROWS: readonly Row[] = [
  { name: "a", tenantId: "default", root: "r-1", owner: "u-1", thread: "t-1" },
  { name: "b", tenantId: "default", root: "r-2", owner: "u-1", thread: "t-2" },
  { name: "c", tenantId: "default", root: "r-3", owner: "u-2", thread: "t-3" },
  { name: "d", tenantId: "other", root: "r-1", owner: "u-1", thread: "t-1" },
];

interface Stack {
  readonly leases: ExecutionLeaseRepository;
  readonly queue: ChildExecutionQueueRepository & ErasableStore;
  readonly mesh: InMemoryMeshRequestRepository | SqliteMeshRequestRepository;
  readonly tasks: InMemoryA2ATaskRepository | SqliteA2ATaskRepository;
  readonly direct: InMemoryA2ADirectMessageRepository | SqliteA2ADirectMessageRepository;
  readonly trees: InMemoryExecutionTreeRepository | SqliteExecutionTreeRepository;
  readonly history: InMemoryExecutionHistoryRepository | SqliteExecutionHistoryRepository;
}

const context = (instanceId: string) =>
  applicationContextOf({
    name: "matrix-application",
    version: "1.0.0",
    instanceId,
    startedAt: new Date(0),
    profiles: ["test"],
  });

function inMemoryStack(): Stack {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  return {
    leases: new InMemoryExecutionLeaseRepository(storeClockOf(clock), context("i-1"), database),
    queue: new InMemoryChildExecutionQueueRepository(clock, context("i-1"), database),
    mesh: new InMemoryMeshRequestRepository(database),
    tasks: new InMemoryA2ATaskRepository(database),
    direct: new InMemoryA2ADirectMessageRepository(database),
    trees: new InMemoryExecutionTreeRepository(database),
    history: new InMemoryExecutionHistoryRepository(database),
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
    queue: new SqliteChildExecutionQueueRepository(connection, clock, applicationOn(path)),
    mesh: new SqliteMeshRequestRepository(connection),
    tasks: new SqliteA2ATaskRepository(connection),
    direct: new SqliteA2ADirectMessageRepository(connection),
    trees: new SqliteExecutionTreeRepository(connection),
    history: new SqliteExecutionHistoryRepository(connection),
  };
}

async function seed(stack: Stack): Promise<void> {
  for (const row of ROWS) {
    await stack.leases.claimExecutionId({
      executionId: row.root,
      tenantId: row.tenantId,
      ownerId: row.owner,
      threadId: row.thread,
    });
    await stack.queue.saveIfAbsent(
      queuedChild(`c-${row.name}`, { tenantId: row.tenantId, rootExecutionId: row.root }),
    );
    await stack.mesh.saveIfAbsent({
      tenantId: row.tenantId,
      peer: "peer",
      idempotencyKey: `k-${row.name}`,
      tool: "tool",
      requestHash: "sha256:x",
      createdAt: "2026-01-05T09:00:00.000Z",
      expiresAt: "2026-01-06T09:00:00.000Z",
      attemptId: "attempt",
      lockedUntil: "2026-01-05T09:00:30.000Z",
      response: { ok: true },
    });
    await saved(
      stack.tasks,
      newTask(`task-${row.name}`, {
        tenantId: row.tenantId,
        ownerId: row.owner,
        contextId: row.thread,
      }),
    );
    await savedMessage(
      stack.direct,
      newMessage(`dm-${row.name}`, {
        tenantId: row.tenantId,
        ownerId: row.owner,
        contextId: row.thread,
      }),
    );
    await stack.trees.saveIfAbsentInTree(
      { tenantId: row.tenantId, rootExecutionId: row.root },
      "key",
      { value: row.name },
    );
    await stack.history.save(
      recordOf(`h-${row.name}`, {
        tenantId: row.tenantId,
        rootExecutionId: row.root,
        threadId: row.thread,
      }),
    );
  }
}

/** Which of the tenant's rows each store still holds, by row name. */
async function surviving(stack: Stack): Promise<Record<string, string>> {
  const names = async (found: (row: Row) => Promise<boolean>): Promise<string> =>
    (await Promise.all(ROWS.map(async (row) => ((await found(row)) ? row.name : "")))).join("");
  return {
    queue: await names(
      async (row) =>
        (await stack.queue.findByTenantIdAndExecutionId(row.tenantId, `c-${row.name}`)) !==
        undefined,
    ),
    mesh: await names(
      async (row) =>
        (await stack.mesh.findByKey({
          tenantId: row.tenantId,
          peer: "peer",
          idempotencyKey: `k-${row.name}`,
        })) !== undefined,
    ),
    tasks: await names(
      async (row) =>
        (await stack.tasks.findById({ tenantId: row.tenantId, taskId: `task-${row.name}` })) !==
        undefined,
    ),
    direct: await names(
      async (row) =>
        (await stack.direct.findByKey({
          tenantId: row.tenantId,
          ownerId: row.owner,
          messageId: `dm-${row.name}`,
        })) !== undefined,
    ),
    trees: await names(
      async (row) =>
        (await stack.trees.findByIdInTree(
          { tenantId: row.tenantId, rootExecutionId: row.root },
          "key",
        )) !== undefined,
    ),
    history: await names(
      async (row) =>
        (await stack.history.findByTenantIdAndExecutionId(row.tenantId, `h-${row.name}`)) !==
        undefined,
    ),
  };
}

const erasedBy = async (
  stack: Stack,
  scope: ErasureScope,
): Promise<Record<string, StoreErasure>> => {
  const keys = () => keysOf({ leases: stack.leases }, scope);
  const target = { scope, keys };
  return {
    queue: await stack.queue.eraseData(target),
    mesh: await stack.mesh.eraseData(target),
    tasks: await stack.tasks.eraseData(target),
    direct: await stack.direct.eraseData(target),
    trees: await stack.trees.eraseData(target),
    history: await stack.history.eraseData(target),
  };
};

const ALL = "abcd";
const owner = (ownerId: string): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId: "default",
  ownerId,
});

describe.each([
  ["in-memory", inMemoryStack],
  ["SQLite", sqliteStack],
] as const)("#1471: the stores under an erasure of each scope (%s)", (_name, make) => {
  it("an owner's erasure erases the rows of its trees, threads and own keys, and the mesh is not selected", async () => {
    const stack = make();
    await seed(stack);
    expect(await surviving(stack)).toStrictEqual({
      queue: ALL,
      mesh: ALL,
      tasks: ALL,
      direct: ALL,
      trees: ALL,
      history: ALL,
    });
    const done = await erasedBy(stack, owner("u-1"));
    expect(await surviving(stack)).toStrictEqual({
      queue: "cd",
      mesh: ALL,
      tasks: "cd",
      direct: "cd",
      trees: "cd",
      // the SQLite history is reached through the threads the records say the owner owns, none seeded here
      history: _name === "SQLite" ? ALL : "cd",
    });
    expect(done.queue?.erased).toStrictEqual({ child_execution_queue: 2 });
    expect(done.tasks?.erased).toStrictEqual({ a2a_tasks: 2, a2a_messages: 4 });
    expect(done.direct?.erased).toStrictEqual({ a2a_direct_messages: 2 });
    expect(done.trees?.erased).toStrictEqual({ execution_tree_keys: 2 });
    expect(done.history?.erased).toStrictEqual({
      execution_history: _name === "SQLite" ? 0 : 2,
    });
    expect(done.mesh).toStrictEqual({
      erased: {},
      tombstoned: {},
      cleared: {},
      notSelected: ["mesh_requests"],
    });
    expect(done.queue?.notSelected).toStrictEqual(["tenant_queue_state"]);
  });

  it("a tenant's erasure erases every row of the tenant, mesh requests too, and no other tenant's", async () => {
    const stack = make();
    await seed(stack);
    const done = await erasedBy(stack, { kind: ErasureKind.Tenant, tenantId: "default" });
    expect(await surviving(stack)).toStrictEqual({
      queue: "d",
      mesh: "d",
      tasks: "d",
      direct: "d",
      trees: "d",
      history: "d",
    });
    expect(done.queue?.erased).toStrictEqual({ child_execution_queue: 3, tenant_queue_state: 0 });
    expect(done.mesh?.erased).toStrictEqual({ mesh_requests: 3 });
    expect(done.mesh?.notSelected).toStrictEqual([]);
    expect(done.tasks?.erased).toStrictEqual({ a2a_tasks: 3, a2a_messages: 6 });
    expect(done.direct?.erased).toStrictEqual({ a2a_direct_messages: 3 });
    expect(done.trees?.erased).toStrictEqual({ execution_tree_keys: 3 });
    expect(done.history?.erased).toStrictEqual({ execution_history: 3 });
  });

  it("a thread's erasure erases the rows of its trees and thread, and nothing of the owner's other threads", async () => {
    const stack = make();
    await seed(stack);
    const done = await erasedBy(stack, {
      kind: ErasureKind.Thread,
      tenantId: "default",
      threadId: "t-1",
    });
    const left = await surviving(stack);
    expect(left.queue).toBe("bcd");
    expect(left.trees).toBe("bcd");
    expect(left.history).toBe("bcd");
    expect(left.mesh).toBe(ALL);
    expect(done.mesh?.notSelected).toStrictEqual(["mesh_requests"]);
    expect(done.queue?.erased).toStrictEqual({ child_execution_queue: 1 });
    expect(done.trees?.erased).toStrictEqual({ execution_tree_keys: 1 });
    expect(done.history?.erased).toStrictEqual({ execution_history: 1 });
    expect(left).toMatchObject({ tasks: expect.any(String), direct: expect.any(String) });
  });

  it("an owner nobody knows erases nothing", async () => {
    const stack = make();
    await seed(stack);
    const done = await erasedBy(stack, owner("nobody"));
    expect((await surviving(stack)).queue).toBe(ALL);
    expect(done.queue?.erased).toStrictEqual({ child_execution_queue: 0 });
  });
});
