import type { BuiltApp } from "../app/create-app.js";
import { keptSnapshot } from "../app/enqueue-recorded.js";
import type { OwnBuild } from "../app/own-build.js";
import {
  isRootLive,
  isRootThere,
  rootStoresOf,
  waitingRootOf,
} from "../app/scheduled-root-look.js";
import { definedOf, type Clock } from "../infrastructure/clock.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ScheduleDefinition } from "../infrastructure/schedule.repository.js";
import type { ScheduleMeters } from "../metrics/schedule-meters.js";
import type { DeclaredSchedule } from "../schedules/declared-schedule.js";
import type { ScheduleFiringParts } from "../schedules/schedule-evaluation.js";
import { ScheduleFiring } from "../schedules/schedule-firing.js";
import { toldDormant } from "../schedules/schedule-report.js";
import { ScheduleSync } from "../schedules/schedule-sync.js";
import { evaluationTimeOf } from "../schedules/schedule-timeout.js";
import { startScheduler, type Scheduler } from "../schedules/scheduler.js";
import type { AssembledApplication } from "./assemble.js";
import { declaredSchedulesOf } from "./declared-schedules.js";

/** The scheduler of an instance, put together (#1615): loaded with the first background instance, never by the root import. */

export interface ScheduleWorkerSources {
  readonly assembled: AssembledApplication;
  readonly workflows: readonly BuiltApp[];
  readonly infrastructure: Infrastructure;
  readonly ownBuild: OwnBuild;
  readonly log: FrameworkLog;
  readonly stopping: AbortSignal;
  /** Where the slots are counted; none without a meter provider. */
  readonly meters?: ScheduleMeters | undefined;
}

/**
 * What the schedules say to the store as of `clock`, each inside its own time. A calendar that fails does not keep a
 * schedule out of the store, nor the others: its row is looked at when the cadence's next slot comes, and asks it then.
 */
const definitionsOf =
  (
    schedules: ReadonlyMap<string, DeclaredSchedule>,
    {
      clock,
      timer,
      stopping,
      log,
    }: Pick<ScheduleFiringParts, "timer" | "stopping" | "log"> & { readonly clock: Clock },
  ) =>
  (): Promise<readonly ScheduleDefinition[]> =>
    Promise.all(
      [...schedules.values()].map(async (one) => {
        const time = evaluationTimeOf(timer, one.meta.timeout, stopping);
        const now = clock.now();
        try {
          const { definition, dormant } = await one.definitionAt(now, time);
          const { schedule, tenantId } = definition;
          if (dormant !== undefined && one.meta.enabled)
            toldDormant(log, {
              ...{ schedule, tenantId, dormant },
              window: one.meta.calendarSearchWindow,
            });
          return definition;
        } catch (error) {
          stopping.throwIfAborted();
          log.warn(
            "schedule.calendar-failed",
            `${one.meta.name}: its calendar could not say when it is due next, and is asked again at its next slot: ${String(error)}`,
          );
          return one.definitionBeforeCalendar(now);
        } finally {
          time.release();
        }
      }),
    );

const rootsOf = ({
  workflows,
  infrastructure,
  ownBuild,
  log,
}: ScheduleWorkerSources): ScheduleFiringParts["roots"] => {
  const built = new Map(workflows.map((one) => [one.deps.config.name, one]));
  const stores = rootStoresOf(infrastructure);
  return {
    of: (workflow) =>
      definedOf(built.get(workflow) ?? workflows[0], "an instance runs a workflow").scheduled(),
    isThere: (root) =>
      isRootThere(
        { ...stores, onFound: (row) => keptSnapshot({ ownBuild, deps: { log } }, row) },
        root,
      ),
    isLive: (root) => isRootLive(stores, root),
    waitingOf: (root) => waitingRootOf(stores, root),
  };
};

/** Starts the instance's scheduler: it runs until `stopping`. */
export function startSchedules(sources: ScheduleWorkerSources): Scheduler {
  const { workflows, infrastructure, ownBuild, log, stopping, meters } = sources;
  const { schedules: store } = infrastructure;
  const clock: Clock = businessClockOf(infrastructure);
  const timer = infrastructure.clock;
  const { application } = ownBuild;
  const schedules = declaredSchedulesOf(sources.assembled, workflows);
  const own = { application, store, schedules, clock, timer, log, stopping };
  const sync = new ScheduleSync({
    builds: {
      application,
      ref: () => ownBuild.ref,
      liveBuilds: () => ownBuild.records.liveBuilds(application, ownBuild.aliveSince()),
    },
    ...{ store, clock, log, names: [...schedules.keys()] },
    definitions: definitionsOf(schedules, own),
    onDropped: meters?.onDropped,
  });
  return startScheduler({
    ...own,
    instanceId: ownBuild.sources.instanceId,
    build: () => ownBuild.ref,
    timeouts: new Map([...schedules].map(([name, { meta }]) => [name, meta.timeout])),
    sync,
    firing: new ScheduleFiring({
      ...own,
      roots: rootsOf(sources),
      onReport: meters?.onReport,
    }),
  });
}
