/**
 * #1666: an ended record whose input is `undefined` (a root cancelled before its first state
 * checkpoint) loses the key in the JSON a store keeps. It reads back as `input: null` — also a row an
 * earlier version wrote with no key — and the in-memory store keeps the same `null`.
 */
import { describe, expect, it } from "vitest";
import { InMemoryExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { SqliteExecutionHistoryRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-history.repository.js";
import { DAY, recordOf } from "../../../src/testing/contracts/execution-history-data.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

describe("#1666: a record with input undefined", () => {
  it("reads back from SQLite as input null, by id, by thread and by query", async () => {
    const store = new SqliteExecutionHistoryRepository(connectionTo(temporarySqlitePath()));
    await store.save({ ...recordOf("e1"), input: undefined });

    const expected = { ...recordOf("e1"), input: null };
    expect(await store.findByTenantIdAndExecutionId("acme", "e1")).toEqual(expected);
    expect(await store.findAllByExecutionId("e1")).toEqual([expected]);
    expect(await store.findAllByTenantIdAndThreadId("acme", "thread-1")).toEqual([expected]);
    expect((await store.query({ ...DAY, limit: 10 })).items).toEqual([expected]);
  });

  it("keeps null as null on SQLite", async () => {
    const store = new SqliteExecutionHistoryRepository(connectionTo(temporarySqlitePath()));
    await store.save({ ...recordOf("e1"), input: null });
    expect(await store.findByTenantIdAndExecutionId("acme", "e1")).toEqual({
      ...recordOf("e1"),
      input: null,
    });
  });

  it("reads back from the in-memory store as input null, as the JSON stores do", async () => {
    const store = new InMemoryExecutionHistoryRepository(new InMemoryDatabase());
    await store.save({ ...recordOf("e1"), input: undefined });
    expect(await store.findByTenantIdAndExecutionId("acme", "e1")).toEqual({
      ...recordOf("e1"),
      input: null,
    });
  });
});
