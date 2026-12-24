import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { EXECUTION_LEASE } from "../../app/lease-fence.js";
import { StoreError, StoreErrorKind } from "../../core/error-families/store-errors.js";
import { seconds } from "../../units/index.js";
import { CLUSTER_LEASE_EXPIRY } from "../cluster-lease-types.js";

/**
 * The execution leases an older build left in a SQLite file (ADR-0034, ADR-0044): whether one of its processes may still use the
 * file this build is about to migrate, and the refusal when it may.
 */

/** What the lease rows of a file say at one moment. */
export interface OldLeases {
  /** The leases live now: not released and not run out, as `acquire` reads them (`expires_at > now`). */
  readonly count: number;
  /** When the last live one ends, ms; 0 when none is live. */
  readonly until: number;
  /** The latest end and the sum of the epochs of every row, released ones too: rows are never deleted, so a take or a renewal raises one. */
  readonly newest: number;
  readonly epochs: number;
}

const NONE: OldLeases = { count: 0, until: 0, newest: 0, epochs: 0 };

const LeaseSummary = z.object({
  count: z.number(),
  until: z.number(),
  newest: z.number(),
  epochs: z.number(),
});

/**
 * The leases of the file at `now`. SQLite carries no clock of its own, so the time is the caller's: the one the SQLite stores write
 * their expiries by (`StoreClock`), the host's in production.
 */
export function liveLeasesOf(database: DatabaseSync, now: Date): OldLeases {
  const table = database
    .prepare(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'execution_leases'",
    )
    .get();
  if (table === undefined) return NONE;
  return LeaseSummary.parse(
    database
      .prepare(
        `SELECT COUNT(*) FILTER (WHERE released = 0 AND expires_at > :now) AS count,
           COALESCE(MAX(expires_at) FILTER (WHERE released = 0 AND expires_at > :now), 0) AS until,
           COALESCE(MAX(expires_at), 0) AS newest, COALESCE(SUM(lease_epoch), 0) AS epochs
         FROM execution_leases`,
      )
      .get({ now: now.getTime() }),
  );
}

/** The most a lease of SQLite has left: its duration, and room for a small step of the host's clock. */
const LONGEST_LEFT = EXECUTION_LEASE + seconds(5);

/** Whether the live leases run out by themselves soon; a mirrored one never does, and one that ends later than a lease lasts is no measure of time. */
export const isLapsing = ({ until }: OldLeases, now: Date): boolean =>
  until - now.getTime() <= LONGEST_LEFT;

/** Whether a lease was taken or renewed between two looks: only a running process does that. */
export const isUsedSince = (first: OldLeases, later: OldLeases): boolean =>
  later.newest > first.newest || later.epochs > first.epochs;

const WAY_OUT =
  "stop every instance of that version and start again; if you made sure that none runs any more, run agboss db migrate --allow-live-leases once";

/** What the live leases tell, in words. */
function toldBy(live: OldLeases, now: Date): string {
  const { until } = live;
  if (until === CLUSTER_LEASE_EXPIRY.getTime())
    return "one mirrors a lease of the application's @ClusterStorage and has no end here, so the file cannot say whether its process still runs";
  const end = new Date(until).toISOString();
  return isLapsing(live, now)
    ? `the last one ends at ${end}`
    : `the last one ends at ${end}, later than a lease lasts: the clock of this host was probably set back`;
}

/** The refusal of a migration while leases are live: what they tell, and the way out. */
export const liveLeasesRefusal = (live: OldLeases, now: Date): StoreError =>
  StoreError.of(StoreErrorKind.LiveLeases, {
    message: `the SQLite file was written by an older @agboss/core and holds ${String(live.count)} live execution lease${live.count === 1 ? "" : "s"}: ${toldBy(live, now)}; ${WAY_OUT}`,
  });

/** The refusal once a process of the older build showed itself: no way around it but to stop it. */
export const runningProcessRefusal = (): StoreError =>
  StoreError.of(StoreErrorKind.LiveLeases, {
    message:
      "the SQLite file was written by an older @agboss/core and an instance of that version still runs: it took or renewed an execution lease while this start waited; stop every instance of that version and start again",
  });
