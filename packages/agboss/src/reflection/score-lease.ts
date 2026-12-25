import type { Clock } from "../infrastructure/clock.js";
import { ms } from "../units/index.js";

/**
 * The lease of a run while a judge works on it (#1664): a judge may take longer than `scoreLease`, and an instance that is alive keeps
 * its run, so nobody pays for a second verdict. One that died says nothing more, and its lease runs out.
 */

/** How often within its lease a holder says that it is at work: two of its calls may fail and the run is still its own. */
const RENEWALS_PER_LEASE = 3;

/** What a holder renews, and by which clock. */
export interface HeldLease {
  readonly clock: Pick<Clock, "sleep">;
  readonly leaseMs: number;
  /** Claims the run again for a whole lease. */
  readonly renew: () => Promise<unknown>;
}

async function renewing({ clock, leaseMs, renew }: HeldLease, ended: AbortSignal): Promise<void> {
  const every = ms(Math.max(1, Math.floor(leaseMs / RENEWALS_PER_LEASE)));
  for (;;) {
    await clock.sleep(every, ended);
    if (ended.aborted) return;
    // a store that does not answer now may at the next one; the settlement tells whose the run is
    await renew().catch(() => undefined);
  }
}

/** What `work` gives, its lease renewed until then; it returns after the last renewal, so none comes behind the settlement. */
export async function whileHeld<T>(lease: HeldLease, work: () => Promise<T>): Promise<T> {
  const ended = new AbortController();
  const renewal = renewing(lease, ended.signal);
  try {
    return await work();
  } finally {
    ended.abort();
    await renewal;
  }
}
