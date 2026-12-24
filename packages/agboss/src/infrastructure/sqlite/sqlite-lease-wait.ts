import { existsSync } from "node:fs";
import type { ResolvedSettings } from "../../storage/settings.js";
import { minutes, seconds } from "../../units/index.js";
import { keepingAlive, type Clock, type StoreClock } from "../clock.js";
import { openSqliteDatabase } from "./sqlite-open.js";
import { blockingLeasesOf } from "./sqlite-schema-version.js";

/**
 * The start over a SQLite file an older build may still use (ADR-0034, ADR-0044): before the file is opened and migrated, the start
 * waits for the live leases in it to lapse. A killed or stopped process renews none, so its leases end within their own time; a
 * running one renews them and outlasts the wait, and the open then refuses with `StoreError.LiveLeases`. It waits here, not in the
 * open: that is synchronous and would block the event loop. The bounds are those of the PostgreSQL store.
 */

/** The shortest wait: twice the default lease. */
const SHORTEST_WAIT = minutes(1);
/** The longest: a lease with more than half of it left is refused, not waited for. */
const LONGEST_WAIT = minutes(10);
/** How often it looks. */
const POLL = seconds(1);

/** Twice what the longest lease has left, within the bounds: a holder renews long before the end, so a running one shows itself. */
const waitFor = (left: number): number => Math.max(SHORTEST_WAIT, Math.min(2 * left, LONGEST_WAIT));

/** Resolves when no live lease keeps this build from migrating the file, or when the wait is over: the open decides. */
export async function sqliteLeasesLapsed(
  { path, isTemporary }: ResolvedSettings,
  clocks: { readonly clock: Clock; readonly storeClock: Pick<StoreClock, "now"> },
): Promise<void> {
  if (isTemporary === true || typeof path !== "string" || !existsSync(path)) return;
  const { clock, storeClock } = clocks;
  const database = openSqliteDatabase(path);
  try {
    const first = blockingLeasesOf(database, storeClock.now());
    if (first.count === 0) return;
    const wait = waitFor(first.until - storeClock.now().getTime());
    process.emitWarning(
      `the SQLite file was written by an older @agboss/core and holds live execution leases: the start waits up to ${String(Math.ceil(wait / 1000))} s for them to end; stop every instance of that version`,
      { code: "AGBOSS_SQLITE_LEASE_WAIT" },
    );
    // the looks are counted, not timed: a step of the host's clock neither ends the wait nor prolongs it
    await keepingAlive(async () => {
      for (let looks = Math.ceil(wait / POLL); looks > 0; looks -= 1) {
        await clock.sleep(POLL);
        if (blockingLeasesOf(database, storeClock.now()).count === 0) return;
      }
    });
  } finally {
    database.close();
  }
}
