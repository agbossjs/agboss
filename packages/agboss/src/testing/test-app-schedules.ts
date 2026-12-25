import type { ScheduleCommands } from "../app/schedule-control-types.js";
import type { BuiltApplication } from "../application/create-app.js";

/** The operator's calls on the schedules of a test app (#1615), over `check` (the test environment's guard) and the built application. */
export const scheduleCallsUnder = (
  check: <T>(work: () => Promise<T>) => Promise<T>,
  built: () => Promise<BuiltApplication>,
): ScheduleCommands => {
  const asked = <T>(call: (app: BuiltApplication["app"]) => Promise<T>): Promise<T> =>
    check(async () => call((await built()).app));
  return {
    listSchedules: () => asked((app) => app.listSchedules()),
    pauseSchedule: (name, options) => asked((app) => app.pauseSchedule(name, options)),
    resumeSchedule: (name, options) => asked((app) => app.resumeSchedule(name, options)),
    triggerScheduleNow: (name, options) => asked((app) => app.triggerScheduleNow(name, options)),
    readmitTenant: (tenantId, options) => asked((app) => app.readmitTenant(tenantId, options)),
  };
};
