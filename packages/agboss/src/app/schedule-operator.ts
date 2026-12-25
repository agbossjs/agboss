import type { PauseActor } from "../channels/pause-contexts.js";
import { ScheduleError } from "../core/error-families/schedule-errors.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import type { EnqueuedExecution } from "./enqueue-types.js";
import type { ScheduleCommands, ScheduleStatusRecord } from "./schedule-control-types.js";

/**
 * The operator's calls on the schedules within a tenant (#1615), one for `agboss schedules` and `/control/v1/schedules`: the calls of
 * the application reach every tenant's schedules, so whoever may act in one tenant only is held to it here. A schedule of another
 * tenant is unknown, just as one that nobody declared.
 */

/** One tenant's schedules (the default tenant's when none is named), or every tenant's. */
export interface ScheduleScope {
  readonly tenantId?: string | undefined;
  readonly allTenants?: true | undefined;
}

export type ScheduleAction = "pause" | "resume" | "trigger";

/** What an operator asks of one schedule. */
export interface ScheduleChange {
  readonly action: ScheduleAction;
  readonly name: string;
  readonly tenantId?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly actor?: PauseActor | undefined;
  /** Of a pause. */
  readonly reason?: string | undefined;
  /** Of a resume. */
  readonly catchUp?: boolean | undefined;
  /** Of a trigger. */
  readonly idempotencyKey?: string | undefined;
}

/** What a dry run says: the schedule as it is, and whether the call would change or start anything. */
export interface ScheduleDryRun {
  readonly dryRun: true;
  readonly action: ScheduleAction;
  readonly schedule: ScheduleStatusRecord;
  readonly wouldChange: boolean;
}

/** What was done. */
export interface ScheduleChanged {
  readonly dryRun: false;
  readonly action: ScheduleAction;
  readonly name: string;
  readonly tenantId: string;
  /** The run a trigger started, or answered again under its key. */
  readonly execution?: EnqueuedExecution;
}

export type ScheduleChangeOutput = ScheduleDryRun | ScheduleChanged;

/** The schedules of the scope, by name. */
export async function schedulesWithin(
  app: Pick<ScheduleCommands, "listSchedules">,
  { tenantId = DEFAULT_TENANT_ID, allTenants }: ScheduleScope,
): Promise<readonly ScheduleStatusRecord[]> {
  const all = await app.listSchedules();
  return allTenants === true ? all : all.filter((one) => one.tenantId === tenantId);
}

/**
 * The schedule a change names, before anything of it runs; the refusals the application is known to answer come here too, so that a
 * dry run has them. What only the application knows is not looked at: whether its build declares the schedule and can mask a reason.
 */
export async function scheduleToChange(
  app: Pick<ScheduleCommands, "listSchedules">,
  { action, name, tenantId }: ScheduleChange,
): Promise<ScheduleStatusRecord> {
  const schedule = (await schedulesWithin(app, { tenantId })).find((one) => one.name === name);
  if (schedule === undefined) throw new ScheduleError.Unknown({ schedule: name });
  if (schedule.isErased) throw new ScheduleError.TenantErased({ schedule: name });
  if (action === "trigger" && !schedule.enabled)
    throw new ScheduleError.Disabled({ schedule: name });
  return schedule;
}

/** Whether the call would leave the schedule, or the queue, as it is. A trigger's key may have been used before: only the call finds out. */
function wouldChange(
  { action, reason }: ScheduleChange,
  { isPaused, pauseReason }: ScheduleStatusRecord,
): boolean {
  if (action === "trigger") return true;
  if (action === "resume") return isPaused;
  // a second pause takes its own reason for the old one, or none
  return !isPaused || reason !== undefined || pauseReason !== undefined;
}

/** The change of a schedule `scheduleToChange` found, asked of the application, or what it would do. */
export async function changedSchedule(
  app: ScheduleCommands,
  change: ScheduleChange,
  schedule: ScheduleStatusRecord,
): Promise<ScheduleChangeOutput> {
  const { action, name, actor, reason, catchUp, idempotencyKey } = change;
  if (change.dryRun === true)
    return { dryRun: true, action, schedule, wouldChange: wouldChange(change, schedule) };
  const done = { dryRun: false, action, name, tenantId: schedule.tenantId } as const;
  const { tenantId } = schedule;
  switch (action) {
    case "pause":
      await app.pauseSchedule(name, { reason, actor, tenantId });
      return done;
    case "resume":
      await app.resumeSchedule(name, { catchUp, actor, tenantId });
      return done;
    case "trigger":
      return {
        ...done,
        execution: await app.triggerScheduleNow(name, { idempotencyKey, actor, tenantId }),
      };
  }
}
