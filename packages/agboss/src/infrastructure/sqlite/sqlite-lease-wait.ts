import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { ResolvedSettings } from "../../storage/settings.js";
import { seconds } from "../../units/index.js";
import { keepingAlive, type Clock, type StoreClock } from "../clock.js";
import {
  isLapsing,
  isUsedSince,
  liveLeasesOf,
  runningProcessRefusal,
} from "./sqlite-old-leases.js";
import { openSqliteDatabase } from "./sqlite-open.js";
import { isStopRequired, stampOf } from "./sqlite-schema-version.js";

/**
 * The start over a SQLite file an older build may still use (ADR-0034, ADR-0044): before the file is opened and migrated, the start
 * waits for the live leases in it to run out. A killed or stopped process renews none, so they end within one lease; a lease that is
 * taken or renewed meanwhile proves a running process, and the start is refused at once (`StoreError.LiveLeases`). Leases that do not
 * run out soon are not waited for: the open refuses them. It waits here, not in the open: that is synchronous and would block the loop.
 */

/** How often it looks, and how many times at most: a minute, twice a lease. */
const POLL = seconds(1);
const LOOKS = 60;

interface WaitClocks {
  readonly clock: Clock;
  readonly storeClock: Pick<StoreClock, "now">;
}

/** Resolves when the leases have run out, or the looks: the open decides. */
async function lapsed(database: DatabaseSync, { clock, storeClock }: WaitClocks): Promise<void> {
  const now = storeClock.now();
  const first = liveLeasesOf(database, now);
  if (first.count === 0 || !isLapsing(first, now)) return;
  process.emitWarning(
    `the SQLite file was written by an older @agboss/core and holds live execution leases: the start waits about ${String(Math.ceil((first.until - now.getTime()) / 1000))} s for them to run out; no instance of that version may run`,
    { code: "AGBOSS_SQLITE_LEASE_WAIT" },
  );
  // the looks are counted, not timed: a step of the host's clock does not prolong the wait
  for (let looks = LOOKS; looks > 0; looks -= 1) {
    await clock.sleep(POLL);
    const later = liveLeasesOf(database, storeClock.now());
    // the stamp after the leases: another instance of this build may migrate the file meanwhile, and its leases are no older build's
    if (!isStopRequired(stampOf(database))) return;
    if (isUsedSince(first, later)) throw runningProcessRefusal();
    if (later.count === 0) return;
  }
}

/** Waits for the leases an older build left in the file at `path`, when this build is about to migrate it: a process that only reads (#1849) is not, and its open refuses such a file. */
export async function sqliteLeasesLapsed(
  { path, isTemporary, isReadOnly }: ResolvedSettings,
  clocks: WaitClocks,
): Promise<void> {
  if (isTemporary === true || isReadOnly === true) return;
  if (typeof path !== "string" || !existsSync(path)) return;
  const database = openSqliteDatabase(path);
  try {
    if (isStopRequired(stampOf(database))) await keepingAlive(() => lapsed(database, clocks));
  } finally {
    database.close();
  }
}
