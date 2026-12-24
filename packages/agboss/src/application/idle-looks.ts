import type { Clock } from "../infrastructure/clock.js";
import type { RecoverySweep } from "../infrastructure/recovery.js";
import type { PauseTimers } from "./pause-timers.js";

/** The sweep and the pause timers of a fork (#1286b): nothing to look for, a fork runs one child. */
export function idleLooks(clock: Clock): {
  readonly sweep: RecoverySweep;
  readonly timers: PauseTimers;
} {
  let isStopped = false;
  const stop = (): Promise<void> => {
    isStopped = true;
    return Promise.resolve();
  };
  const now = (): Date => clock.now();
  return {
    sweep: { stop, lastSweptAt: now, isStopped: () => isStopped, wake: () => undefined },
    timers: { stop, lastTickAt: now, isStopped: () => isStopped },
  };
}
