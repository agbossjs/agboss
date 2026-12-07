/**
 * #1356, #1471 (mutation shard `a2a-tasks`): the cancel time a SQLite task's status column holds is read back
 * as a `Date`, as the in-memory store reads it, and both stores erase scoped tasks and messages through `eraseData`.
 */
import { describe, expect, it } from "vitest";
import {
  A2ATaskState,
  type A2ATaskRepository,
} from "../../src/infrastructure/a2a-task.repository.js";
import { ErasureKind, type ErasableStore } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryA2ATaskRepository } from "../../src/infrastructure/in-memory-a2a-task.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SqliteA2ATaskRepository } from "../../src/infrastructure/sqlite/sqlite-a2a-task.repository.js";
import {
  ENDPOINT,
  keyOf,
  messageKeyOf,
  NINE,
  newTask,
  saved,
} from "../../src/testing/contracts/a2a-task-data.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

it("a status written with its cancel time reads it back as that Date", async () => {
  const connection = connectionTo(temporarySqlitePath());
  const tasks = new SqliteA2ATaskRepository(connection);
  await tasks.saveIfAbsent(newTask("t-1"));
  const status = {
    state: A2ATaskState.Working,
    pendingPauses: [],
    cancelRequestedAt: "2026-01-05T09:00:00.000Z",
  };
  connection.database
    .prepare("UPDATE a2a_tasks SET state = ?, status = ?")
    .run(A2ATaskState.Working, JSON.stringify(status));

  const read = await tasks.findById({ tenantId: "default", taskId: "t-1" });

  expect(read?.status.cancelRequestedAt).toEqual(new Date("2026-01-05T09:00:00.000Z"));
});

const STORES: readonly (readonly [string, () => A2ATaskRepository & ErasableStore])[] = [
  ["in-memory", () => new InMemoryA2ATaskRepository(new InMemoryDatabase())],
  ["SQLite", () => new SqliteA2ATaskRepository(connectionTo(temporarySqlitePath()))],
];

describe.each(STORES)("#1471: %s A2ATaskRepository.eraseData", (_kind, makeStore) => {
  it("erases tasks and follow-up messages in the requested owner or tenant scope and leaves other rows intact", async () => {
    const tasks = makeStore();
    const alice = newTask("t-alice", { ownerId: "alice", contextId: "ctx-alice" });
    const bob = newTask("t-bob", { ownerId: "bob", contextId: "ctx-bob" });
    const otherTenant = newTask("t-other", {
      tenantId: "other",
      ownerId: "alice",
      contextId: "ctx-other",
    });
    await saved(tasks, alice);
    await saved(tasks, bob);
    await saved(tasks, otherTenant);
    await tasks.saveMessageIfAbsent({
      endpoint: ENDPOINT,
      tenantId: "default",
      ownerId: "alice",
      messageId: "m-follow-up",
      requestHash: "h-2",
      taskId: "t-alice",
      savedAt: NINE,
    });

    const ownerReport = await tasks.eraseData({
      scope: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "alice" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(ownerReport).toEqual({
      erased: { a2a_tasks: 1, a2a_messages: 2 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(await tasks.findById(keyOf(alice))).toBeUndefined();
    expect(await tasks.findByMessage(messageKeyOf(alice))).toBeUndefined();
    expect(
      await tasks.findByMessage({
        tenantId: "default",
        ownerId: "alice",
        messageId: "m-follow-up",
      }),
    ).toBeUndefined();
    expect(await tasks.findById(keyOf(bob))).toBeDefined();
    expect(await tasks.findById(keyOf(otherTenant))).toBeDefined();

    const tenantReport = await tasks.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "default" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(tenantReport).toEqual({
      erased: { a2a_tasks: 1, a2a_messages: 1 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(await tasks.findById(keyOf(bob))).toBeUndefined();
    expect(await tasks.findByMessage(messageKeyOf(bob))).toBeUndefined();
    expect(await tasks.findById(keyOf(otherTenant))).toBeDefined();
  });
});
