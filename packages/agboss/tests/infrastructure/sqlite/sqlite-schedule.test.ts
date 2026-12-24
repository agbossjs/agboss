/**
 * #1615: what the SQLite store of the schedules adds to its contract (`scheduleContract`): the two tables in a file an
 * earlier build made, a row that survives the process, and a look that takes no write lock when nothing is due.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  isSqliteImplementation,
  SqliteConnection,
} from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteScheduleRepository } from "../../../src/infrastructure/sqlite/sqlite-schedule.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import {
  APPLICATION,
  at,
  claimAt,
  claimedAt,
  declared,
  recordIn,
} from "../../../src/testing/contracts/schedule-data.js";

const newFile = (): string => join(mkdtempSync(join(tmpdir(), "schedules-")), "agboss.sqlite");

function storeOn(path: string): SqliteScheduleRepository {
  const connection = new SqliteConnection({ kind: "sqlite", path });
  onTestFinished(() => {
    connection.onDestroy();
  });
  return new SqliteScheduleRepository(connection, new VirtualClock(at(0)));
}

describe("#1615: SqliteScheduleRepository", () => {
  it("is an implementation of the application's SQLite storage", () => {
    expect(isSqliteImplementation(storeOn(newFile()))).toBe(true);
  });

  it("adds its tables to a file that has none, with the stamp as it was", async () => {
    const path = newFile();
    await storeOn(path).ping();
    const raw = new DatabaseSync(path);
    raw.exec(
      "DROP TABLE agboss_schedules; DROP TABLE agboss_schedule_fires; DROP TABLE agboss_schedule_erased_tenants",
    );
    raw.close();

    const store = storeOn(path);
    await declared(store);

    expect((await recordIn(store)).nextFireAt).toEqual(at(0));
  });

  it("a fire reserved before a restart is there after it", async () => {
    const path = newFile();
    const before = storeOn(path);
    await declared(before);
    const { claim } = await claimedAt(before, at(0));
    await before.reserveFire(claim, { slotAt: at(0), executionId: "e-1" });

    expect((await recordIn(storeOn(path))).reserved).toEqual({
      slotAt: at(0),
      executionId: "e-1",
    });
  });

  it("a look that finds nothing due does not wait for another process's write", async () => {
    const path = newFile();
    const store = storeOn(path);
    await declared(store, { nextFireAt: at(5) });
    const other = new DatabaseSync(path);
    onTestFinished(() => {
      other.close();
    });
    other.exec("BEGIN IMMEDIATE");

    expect(await store.claimDue(APPLICATION, claimAt(at(0)))).toEqual([]);

    other.exec("ROLLBACK");
  });
});
