import type { ChildTakeParts } from "../app/remote/child-take.js";
import type { RemoteChildren } from "../flow/runtime/remote/remote-child.js";
import { lazyLoad } from "../infrastructure/clock.js";

/**
 * Whether no worker runs a claimed child (#1882): its lease can be had now, and goes back at once. It is taken the way a worker takes
 * it: a store tells of a lost holder once, at the first take after it, so what that holder had under way is written down here too
 * (#1850). A store that does not answer, a loss that cannot be written and a row that is no longer this claim say no: the parent waits
 * on and looks again.
 */
export function childIdleOf(partsOf: () => Promise<ChildTakeParts>): RemoteChildren["isIdle"] {
  return async (row) => {
    const { takeChildLease } = await lazyLoad(import("../app/remote/child-take.js"));
    const lease = await partsOf()
      .then((parts) => takeChildLease(parts, row, false))
      .catch((): undefined => undefined);
    if (lease === undefined) return false;
    // one that could not be given back runs out
    await lease.release().catch((): undefined => undefined);
    return true;
  };
}
