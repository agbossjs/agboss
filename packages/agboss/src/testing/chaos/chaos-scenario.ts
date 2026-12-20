import { ExecutionLeaseLostError } from "../../app/lease-lost.js";
import type { Class } from "../../components/injection.js";
import { seconds } from "../../units/index.js";
import { withTestNetwork } from "../network-guard.js";
import { CrashRecoveryViolationError } from "./chaos-errors.js";
import { openRun, REAL_WAIT, settle, until, type ChaosRun } from "./chaos-run.js";
import type { VerifyCrashRecoveryOptions } from "./chaos-types.js";
import type { ArmedSeam } from "./seam-gate.js";

/**
 * One scenario (#1623): the primary held at the armed seam, its lease frozen; the clock moved past
 * the lease until the other instance's sweep took the tree over and ended it; then the primary let
 * go and thawed — its late continuation must be refused — and only then, its rejection settled, the
 * run is read.
 */

/** How the scenario's primary ended after its thaw. */
export interface ZombieEnd {
  readonly isSettled: boolean;
  readonly error: unknown;
}

/** What a scenario leaves to check. */
export interface ScenarioRun {
  readonly run: ChaosRun;
  readonly zombie: ZombieEnd;
}

/** The longest a takeover may take: this many 10 s steps of the virtual clock. */
const TAKEOVER_STEPS = 24;

/** Whether the zombie was refused: its lease lost or a write fenced. */
export const isFenced = (error: unknown): boolean =>
  error instanceof ExecutionLeaseLostError ||
  (error as { readonly code?: unknown } | undefined)?.code === "execution.fenced";

/** Moves the clock until the other instance ended the tree (or the steps ran out). */
async function takeOver(run: ChaosRun): Promise<void> {
  run.leases.freeze(run.apps[0]);
  for (let step = 0; step < TAKEOVER_STEPS && !run.observer.isTreeOver; step += 1) {
    await run.environment.clock.advance(seconds(10));
    await settle();
  }
}

/** Runs `armed` against a fresh run; never leaves the primary held or frozen. */
export async function runScenario(
  application: Class,
  options: VerifyCrashRecoveryOptions,
  armed: ArmedSeam,
  realWait = REAL_WAIT,
): Promise<ScenarioRun> {
  const run = await openRun(application, options);
  run.interceptor.arm(armed);
  const zombie = { isSettled: false, error: undefined as unknown };
  try {
    await withTestNetwork(run.environment.networkPolicy, async () => {
      const call = options.execute(run.context).then(
        () => undefined,
        (error: unknown) => {
          zombie.error = error;
        },
      );
      void call.finally(() => {
        zombie.isSettled = true;
      });
      if (!(await until(() => run.interceptor.gate.isReached || zombie.isSettled, realWait)))
        throw new CrashRecoveryViolationError(
          "chaos.seam-not-reached",
          { seam: armed.seam, faultPhase: armed.phase },
          `the primary never reached the seam within ${String(realWait)} ms of real time`,
        );
      if (!run.interceptor.gate.isReached)
        throw new CrashRecoveryViolationError(
          "chaos.seam-not-reached",
          { seam: armed.seam, faultPhase: armed.phase },
          "the primary's execution ended before it reached the seam",
          zombie.error,
        );
      await takeOver(run);
      // thaw first, then settle the zombie's end: its late writes are exercised before anything is read
      run.interceptor.gate.release();
      run.leases.thaw(run.apps[0]);
      await until(() => zombie.isSettled, realWait);
      await settle();
    });
    return { run, zombie };
  } finally {
    run.interceptor.gate.release();
    run.leases.thaw(run.apps[0]);
    await run.environment.close();
  }
}
