import type { BuiltApp } from "../app/create-app.js";
import type { RecoverySweep } from "../infrastructure/recovery.js";
import type { InstanceParts } from "./graceful-stop.js";

/** What the sweep's orphan look wakes, by workflow: a root beside an untaken answer (#1187), a parked root an unpause died on (#1341c). */
export const wakesOf = (
  workflows: readonly BuiltApp[],
): {
  readonly wakes: ReadonlyMap<string, BuiltApp["wakeAnswered"]>;
  readonly parked: ReadonlyMap<string, BuiltApp["wakeParked"]>;
} => ({
  wakes: new Map(workflows.map((one) => [one.deps.config.name, one.wakeAnswered])),
  parked: new Map(workflows.map((one) => [one.deps.config.name, one.wakeParked])),
});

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
