import type { ExperimentService } from "../experiments/experiment-service.js";
import type { Monitored } from "../experiments/monitored.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { isCanaryOf, mayRun } from "./canary.js";
import { isLookedAt, type ExperimentWatch } from "./experiment-watch.js";
import type { ExperimentHost } from "./instance-experiments.js";
import type { TimerLook } from "./pause-timers.js";

/** The monitoring of the experiments by one instance (#1665). */
export interface Watching {
  /** What an instance of the cluster watches of the experiments: this one from the moment its timers run. */
  readonly monitored: () => Promise<Monitored>;
  /** The look for the instance's timers, the monitor's code loaded with its first tick. */
  readonly begun: (service: ExperimentService) => TimerLook;
}

/** The monitor over the instance's stores. */
async function watchOf(
  host: ExperimentHost,
  now: () => Date,
  service: ExperimentService,
): Promise<ExperimentWatch> {
  const [{ ExperimentWatch: Watch }, { ExperimentMonitor }, { experimentReadersOf }, availability] =
    await Promise.all([
      lazyLoad(import("./experiment-watch.js")),
      lazyLoad(import("../experiments/experiment-monitor.js")),
      lazyLoad(import("./experiment-readers.js")),
      lazyLoad(import("./variant-availability.js")),
    ]);
  const { infrastructure, log } = host.base.pii;
  const { rootQueue, rateLimits, experiments: repository, clock } = infrastructure;
  const { ownBuild } = host.base.own;
  const readers = experimentReadersOf(infrastructure, {
    ...{ ownBuild, now, assembled: host.assembled },
    bucketWidthMs: host.assembled.reflection?.bucketWidthMs,
  });
  const monitor = new ExperimentMonitor({
    ...{ repository, service, now, ...readers },
    isUnavailable: availability.variantAvailabilityOf({
      rootQueue,
      mayRun: (needs) => mayRun(ownBuild, needs),
    }),
  });
  return new Watch({
    ...{ rateLimits, clock, log, monitor, isReserve: isCanaryOf(host.options) },
    onLooked: host.base.observed.onExperimentLook,
  });
}

export function watchingOf(host: ExperimentHost, now: () => Date): Watching {
  const { rateLimits } = host.base.pii.infrastructure;
  const bucketWidthMs = host.assembled.reflection?.bucketWidthMs;
  const isRecording = bucketWidthMs !== undefined;
  let isWatching = false;
  return {
    monitored: async () => {
      const monitor = isWatching || (await isLookedAt(rateLimits));
      return {
        monitor,
        runs: monitor && isRecording,
        bucketWidthMs,
      };
    },
    begun: (service) => {
      isWatching = true;
      let watch: Promise<ExperimentWatch> | undefined;
      return {
        name: "experiments",
        run: async () => {
          watch ??= watchOf(host, now, service);
          await (await watch).run();
        },
        settled: async () => {
          await (await watch)?.settled();
        },
      };
    },
  };
}
