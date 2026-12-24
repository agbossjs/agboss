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
import { storeClockOf } from "../../helpers/store-clock.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import {
  APPLICATION,
  at,
  claimedNow,
  claimOf,
  declared,
  dueAt,
  FIRE,
  recordIn,
  RESERVED,
  reservedIn,
} from "../../../src/testing/contracts/schedule-data.js";

const newFile = (): string => join(mkdtempSync(join(tmpdir(), "schedules-")), "agboss.sqlite");

function storeOn(path: string): SqliteScheduleRepository {
  const connection = new SqliteConnection({ kind: "sqlite", path });
  onTestFinished(() => {
    connection.onDestroy();
  });
  return new SqliteScheduleRepository(connection, storeClockOf(new VirtualClock(at(0))));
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
    await reservedIn(storeOn(path));

    expect((await recordIn(storeOn(path))).reserved).toEqual(RESERVED);
  });

  it("a write leaves the columns of a newer build as they are", async () => {
    const path = newFile();
    const store = storeOn(path);
    await declared(store);
    const newer = new DatabaseSync(path);
    onTestFinished(() => {
      newer.close();
    });
    newer.exec("ALTER TABLE agboss_schedules ADD COLUMN of_a_newer_build TEXT DEFAULT 'none'");
    newer.exec("UPDATE agboss_schedules SET of_a_newer_build = 'kept'");

    const { claim } = await claimedNow(store);
    await store.reserveFire(claim, FIRE);

    expect(newer.prepare("SELECT of_a_newer_build AS kept FROM agboss_schedules").get()).toEqual({
      kept: "kept",
    });
  });

  it("a look that finds nothing due does not wait for another process's write", async () => {
    const path = newFile();
    const store = storeOn(path);
    await declared(store, dueAt(5));
    const other = new DatabaseSync(path);
    onTestFinished(() => {
      other.close();
    });
    other.exec("BEGIN IMMEDIATE");

    expect(await store.claimDue(APPLICATION, claimOf())).toEqual([]);

    other.exec("ROLLBACK");
  });
});
