import type { RecoverySweep } from "../infrastructure/recovery.js";
import type { InstanceParts } from "./instance-parts.js";

/** What an instance's sweep says at its stop: it stops the sweep, the claimers and the timers together, within the steps' wait. */
export const stoppingOf = (
  sweep: RecoverySweep,
  claimers: readonly { readonly stop: () => Promise<void> }[],
  stopTimers: () => Promise<void>,
  parts: Pick<InstanceParts, "stepsAtStop">,
): RecoverySweep => ({
  stop: () =>
    parts.stepsAtStop.within(
      Promise.all([sweep.stop(), ...claimers.map((one) => one.stop()), stopTimers()]),
    ),
  lastSweptAt: () => sweep.lastSweptAt(),
  isStopped: () => sweep.isStopped(),
  wake: (root) => {
    sweep.wake(root);
  },
  hear: (root) => {
    sweep.hear(root);
  },
});
