/** #1613 AC2: what the two stores say when they refuse, and what they keep beside the events — the parts the contract cannot see. */
import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { isSqliteImplementation } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionStreamRepository } from "../../src/infrastructure/sqlite/sqlite-execution-stream.repository.js";
import {
  capped,
  delta,
  deltas,
  keyOf,
  TREE,
} from "../../src/testing/contracts/execution-stream-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";

const KEY = keyOf(TREE);

describe("the in-memory execution stream store (#1613)", () => {
  it("an erased tree refuses a write and a read by the name of what was asked", async () => {
    const database = new InMemoryDatabase();
    const store = new InMemoryExecutionStreamRepository(database);
    database.treeFences.set(
      treeKeyOf(TREE.tenantId, TREE.rootExecutionId),
      asFixture({ erasedAt: 1 }),
    );

    await expect(store.appendBatch(TREE, deltas(TREE, 1), capped(10))).rejects.toMatchObject({
      effect: "appendExecutionStream",
    });
    await expect(store.readAfter(KEY, 0, 10)).rejects.toMatchObject({
      effect: "readExecutionStream",
    });
    await expect(store.readAfter(KEY, 0, 10)).rejects.toBeInstanceOf(ExecutionError.Erased);
  });

  it("a watcher is woken by a write; closing one leaves the others, closing the last leaves none", async () => {
    const database = new InMemoryDatabase();
    const store = new InMemoryExecutionStreamRepository(database);
    const woken: string[] = [];
    const first = await store.watchTree(KEY, () => woken.push("first"));
    const second = await store.watchTree(KEY, () => woken.push("second"));

    await store.appendBatch(TREE, deltas(TREE, 1), capped(10));
    await first.close();
    await store.appendBatch(TREE, deltas(TREE, 1), capped(10));
    expect(database.executionStreamWatchers.size).toBe(1);
    await second.close();

    expect(woken).toEqual(["first", "second", "second"]);
    expect(database.executionStreamWatchers.size).toBe(0);
  });
});

function sqlite() {
  const connection = connectionTo(temporarySqlitePath());
  const clock = new VirtualClock();
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    storeClockOf(clock),
    applicationContextOf({
      name: "a",
      version: "1.0.0",
      instanceId: "i",
      startedAt: new Date(0),
      profiles: ["test"],
    }),
  );
  const store = new SqliteExecutionStreamRepository(connection);
  const rows = (sql: string, ...values: (string | number)[]) =>
    connection.database.prepare(sql).all(...values);
  return { connection, leases, store, rows };
}

describe("the SQLite execution stream store (#1613)", () => {
  it("is a SQLite implementation, and an erased tree refuses a write and a read by the name of what was asked", async () => {
    const { connection, leases, store } = sqlite();
    await leases.claimExecutionId({
      executionId: TREE.rootExecutionId,
      tenantId: TREE.tenantId,
      ownerId: "o",
      threadId: "th",
    });
    await leases.markErased({
      tenantId: TREE.tenantId,
      rootExecutionId: TREE.rootExecutionId,
      ownerId: "o",
      threadId: "th",
    });

    expect(isSqliteImplementation(store)).toBe(true);
    expect(connection).toBeDefined();
    await expect(store.appendBatch(TREE, deltas(TREE, 1), capped(10))).rejects.toMatchObject({
      effect: "appendExecutionStream",
    });
    await expect(store.readAfter(KEY, 0, 10)).rejects.toMatchObject({
      effect: "readExecutionStream",
    });
  });

  it("the head keeps when the stream was last written to: the newest event's time, 0 for a time that is no date", async () => {
    const { store, rows } = sqlite();

    await store.appendBatch(
      TREE,
      [delta(TREE, "a", 5), delta(TREE, "b", 9), delta(TREE, "c", 2)],
      capped(10),
    );
    const written = rows(
      "SELECT updated_at FROM execution_stream_heads WHERE root_execution_id = ?",
      TREE.rootExecutionId,
    );
    await store.appendBatch(TREE, [{ ...delta(TREE, "d"), at: "not a date" }], capped(10));
    const after = rows(
      "SELECT updated_at FROM execution_stream_heads WHERE root_execution_id = ?",
      TREE.rootExecutionId,
    );

    expect(written).toEqual([{ updated_at: Date.UTC(2026, 11, 1, 9, 0, 9) }]);
    expect(after).toEqual([{ updated_at: Date.UTC(2026, 11, 1, 9, 0, 9) }]);
  });

  it("a stream whose expiry moved while the sweep asked whether its tree ended is not removed", async () => {
    const { store, rows } = sqlite();
    const now = new Date();
    await store.appendBatch(
      TREE,
      deltas(TREE, 2),
      capped(10, { isTerminal: true, expiresAt: new Date(now.getTime() - 1000) }),
    );

    const removed = await store.deleteExpired(now, async () => {
      // a reopening write while the sweep waited: the stream has a later expiry
      await store.appendBatch(
        TREE,
        deltas(TREE, 1),
        capped(10, { isTerminal: true, expiresAt: new Date(now.getTime() + hours(1)) }),
      );
      return true;
    });

    expect(removed).toBe(0);
    expect(rows("SELECT count(*) AS n FROM execution_stream_events")).toEqual([{ n: 3 }]);
  });

  it("an event row with a column of the wrong type is unreadable, naming what it was", async () => {
    const { store, connection } = sqlite();
    await store.appendBatch(TREE, deltas(TREE, 1), capped(10));
    connection.database.prepare("UPDATE execution_stream_events SET workflow = x'00'").run();

    await expect(store.readAfter(KEY, 0, 10)).rejects.toThrow(/execution stream event/u);
  });

  it("an event row whose JSON names no kind is unreadable, naming what it was", async () => {
    const { store, connection } = sqlite();
    await store.appendBatch(TREE, deltas(TREE, 1), capped(10));
    connection.database.prepare("UPDATE execution_stream_events SET event = '{}'").run();

    await expect(store.readAfter(KEY, 0, 10)).rejects.toThrow(/execution stream event/u);
  });
});
