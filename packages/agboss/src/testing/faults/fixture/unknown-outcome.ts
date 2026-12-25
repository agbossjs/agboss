import { errorChainOf } from "../../../core/error-causes.js";
import { isStoreOutcomeUnknown } from "../../../infrastructure/store-call-timeout.js";

/**
 * Whether `error` carries a store call of unknown outcome (#928) in its chain of causes: what a
 * holder's call that the store did not answer in time rejects with (the lease lost, its cause the
 * timeout). The framework hands the tree over on it; the sabotages of #928 act on it instead.
 */
export function isUnknownOutcome(error: unknown): boolean {
  for (const current of errorChainOf(error, { limit: 8 })) {
    if (isStoreOutcomeUnknown(current)) return true;
  }
  return false;
}
