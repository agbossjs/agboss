import type { BuiltApp } from "../app/create-app.js";
import {
  pausedSchedule,
  readmittedTenant,
  resumedSchedule,
  schedulesIn,
  type ScheduleControlParts,
} from "../app/schedule-commands.js";
import type { ScheduleCommands } from "../app/schedule-control-types.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { AssembledApplication } from "./assemble.js";
import type { ScheduleTriggerParts } from "./schedule-trigger.js";

/** The operator's calls on the schedules of an instance's application (#1615). */
export function scheduleCallsOf(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
  infrastructure: ScheduleTriggerParts["infrastructure"],
  log: FrameworkLog,
): ScheduleCommands {
  const built = new Map(workflows.map((one) => [one.deps.config.name, one]));
  const parts: ScheduleControlParts = {
    ...{ application: assembled.name, store: infrastructure.schedules, log },
    policiesOf: (workflow) => built.get(workflow)?.deps,
  };
  return {
    listSchedules: () => schedulesIn(parts),
    pauseSchedule: (name, options = {}) => pausedSchedule(parts, name, options),
    resumeSchedule: (name, options = {}) => resumedSchedule(parts, name, options),
    readmitTenant: (tenantId, options = {}) => readmittedTenant(parts, tenantId, options),
    triggerScheduleNow: async (name, options = {}) => {
      const { triggeredSchedule } = await lazyLoad(import("./schedule-trigger.js"));
      return triggeredSchedule({ assembled, workflows, infrastructure, log }, name, options);
    },
  };
}
