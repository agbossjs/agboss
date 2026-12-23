/**
 * What a schedule does with the slots that came due while no pod fired them (#1615 Q2, Q3): a downtime, a scale-to-zero
 * cold start, a long evaluation. Of the missed slots S1..Sn only the latest, Sn, can fire — never a backfill —; the
 * others are counted for the metric. The count is a number, not rows: nothing is written per skipped slot.
 */
import { ScheduleMisfirePolicy } from "./misfire-policy.js";

export interface MisfireInput {
  /** The raw slot strictly after an instant, or `undefined`. */
  readonly nextRaw: (after: number) => number | undefined;
  /** The oldest slot that is due (`next_fire_at`), at or before `now`. */
  readonly dueAt: number;
  readonly now: number;
  /** How late a slot may still fire (epoch ms span). */
  readonly grace: number;
  readonly policy: ScheduleMisfirePolicy;
}

export interface MisfirePlan {
  /** The slot to fire, if any: the latest due one. */
  readonly fire?: number;
  /** The slots dropped as misfires: all but the fired one. */
  readonly missed: number;
  /** The first slot after `now`, where the schedule goes on (`undefined` when the cadence has no more). */
  readonly next: number | undefined;
}

/** The plan for the slots due at `now`. */
export function planMisfire(input: MisfireInput): MisfirePlan {
  const { nextRaw, now, grace, policy } = input;
  let latest = input.dueAt;
  let due = 1;
  let next = nextRaw(latest);
  while (next !== undefined && next <= now) {
    latest = next;
    due++;
    next = nextRaw(latest);
  }
  const fires = policy === ScheduleMisfirePolicy.CatchUpOne || now - latest <= grace;
  return fires ? { fire: latest, missed: due - 1, next } : { missed: due, next };
}
