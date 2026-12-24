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
import { SCHEDULES_ADDED } from "../../../src/infrastructure/sqlite/sqlite-schedule-schema.js";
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
  goingOn,
  MINUTELY,
  recordIn,
  RESERVED,
  reservedIn,
} from "../../../src/testing/contracts/schedule-data.js";

const newFile = (): string => join(mkdtempSync(join(tmpdir(), "schedules-")), "agboss.sqlite");

function storeOn(path: string, minute = 0): SqliteScheduleRepository {
  const connection = new SqliteConnection({ kind: "sqlite", path });
  onTestFinished(() => {
    connection.onDestroy();
  });
  return new SqliteScheduleRepository(connection, storeClockOf(new VirtualClock(at(minute))));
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

  it("a file made before the firing gets the columns it lacks, and its rows go on without a value in them", async () => {
    const path = newFile();
    await reservedIn(storeOn(path));
    const before = new DatabaseSync(path);
    for (const [table, column] of SCHEDULES_ADDED)
      before.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    before.close();

    const store = storeOn(path, 2);
    const row = await recordIn(store);
    expect([row.cadenceSince, row.reserved]).toEqual([undefined, RESERVED]);
    // the same declaration says nothing of the time of the change; the slots that had come are kept as before
    await declared(store);
    expect((await recordIn(store)).cadenceSince).toBeUndefined();
    const { claim } = await claimedNow(store);
    const fired = { ...FIRE, firedAt: at(2) };
    expect(await store.commitEvaluation(claim, goingOn(1, { fired }))).toBe("committed");
    await declared(store, { cadence: "every 3600000 ms", ...dueAt(60) });
    expect(await recordIn(store)).toMatchObject({
      ...{ passedSlotAt: at(1), cadenceSince: at(2), ...dueAt(60) },
      passedRest: { until: at(2), cadence: MINUTELY, since: undefined },
    });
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
