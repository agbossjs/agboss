import type { BuiltApp } from "../app/create-app.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { AssembledApplication } from "./assemble.js";
import type { WorkerParts } from "./instance-workers.js";

export type { ScheduleMetered } from "../metrics/schedule-meters.js";

/** The scheduler of an instance: its stop, and why it did not start when it did not (the instance's probes report it). */
export interface ScheduleWorkerHandle {
  readonly stop: () => Promise<void>;
  readonly startFailure: () => string | undefined;
}

const NONE: ScheduleWorkerHandle = {
  stop: () => Promise.resolve(),
  startFailure: () => undefined,
};

/**
 * The instance's scheduler (#1615), for the roles that run the background: never in the fork of an isolated worker, which
 * runs its one child, nor in an eval attempt, whose cases are started by the suite, nor in a canary (#1665), which runs only what an
 * experiment pins to its build: a slot is control traffic. It stops with the workers: a slot that is
 * not reserved yet is left to another instance, one that is gets its root queued first.
 */
export function schedulesOf(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
  parts: WorkerParts,
  interruption: AbortSignal,
): ScheduleWorkerHandle {
  const { ownBuild, isolated, infrastructure, log, scheduleMeters, isCanary } = parts;
  const isOneRun = isolated?.child !== undefined || isolated?.isVirtual === true;
  if (isOneRun || isCanary === true || ownBuild === undefined || workflows.length === 0)
    return NONE;
  const stopped = new AbortController();
  const stopping = AbortSignal.any([stopped.signal, interruption]);
  let failure: string | undefined;
  const started = lazyLoad(import("./schedule-worker.js"))
    .then(({ startSchedules }) =>
      startSchedules({
        ...{ assembled, workflows, infrastructure, ownBuild, log, stopping },
        meters: scheduleMeters,
      }),
    )
    .catch((error: unknown) => {
      failure = `the scheduler did not start: ${String(error)}`;
      log.error("schedule.start-failed", failure);
      // Stryker disable next-line ObjectLiteral: equivalent: stop() awaits started.ended, and awaiting undefined resolves identically to Promise.resolve()
      return { ended: Promise.resolve() };
    });
  return {
    stop: async () => {
      stopped.abort();
      await (
        await started
      ).ended;
    },
    startFailure: () => failure,
  };
}

/** Workers as one: stopped together, and the first start that failed is told. */
export const allOf = (
  ...workers: readonly {
    readonly stop: () => Promise<void>;
    readonly startFailure?: () => string | undefined;
  }[]
): ScheduleWorkerHandle => ({
  stop: () => Promise.all(workers.map((one) => one.stop())).then(() => undefined),
  startFailure: () =>
    workers.reduce<string | undefined>((found, one) => found ?? one.startFailure?.(), undefined),
});
