import type { FaultRun } from "../facts.js";
import { linearizabilityViolations } from "../linearizability/check.js";
import { a2aTaskViolations } from "./a2a-tasks.js";
import { effectsOnceViolations } from "./effects-once.js";
import { noEffectAfterCancelViolations } from "./no-effect-after-cancel.js";
import { noFrameworkHoldViolations } from "./no-framework-hold.js";
import { pauseNoticeViolations } from "./pause-notices.js";
import { pauseExpiryViolations } from "./pause-expiry.js";
import { oneOwnerViolations } from "./one-owner.js";
import { treeViolations } from "./trees.js";
import { FaultInvariantError, type FaultViolation } from "./violations.js";

/**
 * The invariant checker of the fault suite (#484): every invariant on one run — read through the
 * public API and the store history only — and the run's violations, each named.
 */

/** Every violation of every invariant in `run`. */
export const faultViolationsOf = (run: FaultRun): readonly FaultViolation[] => [
  ...oneOwnerViolations(run),
  ...effectsOnceViolations(run),
  ...treeViolations(run),
  ...linearizabilityViolations(run),
  ...a2aTaskViolations(run),
  ...noEffectAfterCancelViolations(run),
  ...pauseNoticeViolations(run),
  ...pauseExpiryViolations(run),
  ...noFrameworkHoldViolations(run),
];

/** Throws `FaultInvariantError` with every violation when `run` broke an invariant. */
export function assertFaultInvariants(scenario: string, run: FaultRun): void {
  const violations = faultViolationsOf(run);
  if (violations.length > 0) throw new FaultInvariantError({ scenario, violations });
}
