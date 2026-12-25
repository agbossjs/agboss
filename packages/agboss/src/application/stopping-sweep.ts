import type { ApplicationStoppingError } from "../core/errors.js";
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

/** The stop of the sets of the candidate profiles (#1665): they refuse, are interrupted and end with the instance's own workflows. */
export function stoppingSetsOf(
  { experiments, stepsAtStop }: Pick<InstanceParts, "experiments" | "stepsAtStop">,
  interruption: AbortSignal,
): { readonly stop: () => Promise<void> } {
  interruption.addEventListener("abort", () => {
    experiments?.interrupt(interruption.reason as ApplicationStoppingError);
  });
  return { stop: async () => experiments?.close(stepsAtStop.signal) };
}
