/**
 * The sweep of the snapshots reads the queues (#1614): the row of an erased root names none, whatever status it still says. An
 * erasure ends such a row in the same statement; the flag alone decides here, as it does for a claim.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { queuedSnapshotsIn } from "../../src/infrastructure/queued-snapshots.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { queuedSnapshotsOn } from "../../src/infrastructure/sqlite/sqlite-queued-snapshots.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { instanceContextOf } from "../../src/testing/contracts/instance-context.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const { Queued, Running, Paused } = ExecutionRecordStatus;

/** Three rows that a build may still claim, or whose claimer may die: one waits, one is parked, one was claimed. */
const ROWS: readonly QueuedRootExecution[] = [Queued, Paused, Running].map((status) =>
  queuedRoot(status, { status, threadId: `thread-${status}`, snapshotHash: `of-${status}` }),
);
const NAMED = ROWS.map(({ snapshotHash }) => snapshotHash).sort();

function inMemory() {
  const database = new InMemoryDatabase();
  for (const row of ROWS) database.rootQueue.set(row.executionId, row);
  return {
    named: () => queuedSnapshotsIn(database),
    erase: () => {
      for (const row of ROWS) database.rootQueue.set(row.executionId, { ...row, erased: true });
    },
  };
}

async function onSqlite() {
  const connection = connectionTo(temporarySqlitePath());
  const { clock, application } = instanceContextOf(new VirtualClock(), "instance-1");
  const queue = new SqliteRootExecutionQueueRepository(
    connection,
    storeClockOf(clock),
    application,
  );
  for (const row of ROWS) await queue.enqueue(row);
  connection.database.exec("UPDATE root_execution_queue SET status = execution_id");
  return {
    named: () => queuedSnapshotsOn(connection.database),
    erase: () => {
      connection.database.exec("UPDATE root_execution_queue SET erased = 1");
    },
  };
}

describe.each([
  ["in-memory", inMemory],
  ["sqlite", onSqlite],
])("the snapshot of an erased root's row (%s)", (_name, rowsOf) => {
  it("is named while the root is open, and by no row once it is erased", async () => {
    const rows = await rowsOf();
    expect([...rows.named()].sort()).toEqual(NAMED);
    rows.erase();
    expect(rows.named()).toEqual([]);
  });
});
