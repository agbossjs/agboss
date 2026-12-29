import { BOUNDED_CONTRACTS, UNTIMED_CONTRACTS } from "../../infrastructure/contracts.js";

/**
 * Takes the time limit off every store call of this process (#928): a frozen pod's held call is answered after its thaw, its
 * overdue timers do not give it up first. All else stays as in production (#1609): a store's own timeout or a lost connection is
 * an unknown outcome, so the pod hands its tree over. Without that, a store that waits for a killed pod's lock and gives up fails
 * the run, and its rest is deleted.
 */
export function untimeStoreCalls(): void {
  for (const contract of BOUNDED_CONTRACTS) UNTIMED_CONTRACTS.add(contract);
}
