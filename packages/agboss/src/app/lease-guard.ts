import type { HeldExecutionLease } from "./execution-leases.js";

/**
 * What runs between the take of a lease and the frame that releases it (#1609, F11). A failure there — a
 * read the store does not answer — has no holder that gives the lease back, and a kept one is renewed for
 * as long as the process lives: every other instance finds the tree busy and a cancel has no effect.
 */

/**
 * The end of a take that failed: the lease given back, then `error` thrown. A release that fails too does
 * not replace `error`: the renewals stopped before the store was asked, so the lease runs out there.
 */
export async function releasedWith(
  lease: Pick<HeldExecutionLease, "release">,
  error: unknown,
): Promise<never> {
  try {
    await lease.release();
  } catch {
    // `error` is the caller's: the first failure, and the one that says what to do
  }
  throw error;
}

/** `work` under a lease just taken: its value, the lease still held; its failure gives the lease back first. */
export async function orReleased<T>(
  lease: Pick<HeldExecutionLease, "release">,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    return releasedWith(lease, error);
  }
}
