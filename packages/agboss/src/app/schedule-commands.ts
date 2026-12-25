import { ScheduleError } from "../core/error-families/schedule-errors.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ScheduleRecord, ScheduleRepository } from "../infrastructure/schedule.repository.js";
import { maskedOperatorReason } from "./interrupt-requests.js";
import { operatorCallerOf } from "./operator-caller.js";
import type {
  PauseScheduleOptions,
  ResumeScheduleOptions,
  ScheduleCallOptions,
  ScheduleStatusRecord,
} from "./schedule-control-types.js";

/**
 * The operator's calls on the schedules' rows (#1615): `app.listSchedules`, `app.pauseSchedule`, `app.resumeSchedule` and
 * `app.readmitTenant`. Each is one step of the store, so a call whose answer was lost may be repeated; who made it goes to the log
 * and not into the store.
 */

/** What the calls read and write. */
export interface ScheduleControlParts {
  readonly application: string;
  readonly store: Pick<ScheduleRepository, "list" | "pause" | "resume" | "readmitTenant">;
  /** The mask of a workflow's PII policies; `undefined` for a workflow this build does not have. */
  readonly policiesOf: (workflow: string) => Parameters<typeof maskedOperatorReason>[0] | undefined;
  readonly log: FrameworkLog;
}

/** Whether it is enabled, and no slot, waiting or to come, is known. */
const isDormant = ({ isEnabled, erasedAt, nextFireAt, passedSlotAt }: ScheduleRecord): boolean =>
  isEnabled && erasedAt === undefined && nextFireAt === undefined && passedSlotAt === undefined;

const statusOf = (record: ScheduleRecord): ScheduleStatusRecord => ({
  name: record.schedule,
  ...{ workflow: record.workflow, start: record.start, tenantId: record.tenantId },
  ...{ cadence: record.cadence, timeZone: record.timeZone, enabled: record.isEnabled },
  ...{ isPaused: record.isPaused, pauseReason: record.pauseReason },
  ...{ nextFireAt: record.nextFireAt, lastSlotAt: record.lastSlotAt },
  lastFiredAt: record.lastFiredAt,
  activeExecutionId: record.activeExecutionId,
  hasBufferedRun: record.bufferedSlotAt !== undefined,
  isErased: record.erasedAt !== undefined,
  isDormant: isDormant(record),
  droppedSlotAt: record.droppedSlotAt,
  reservedExecutionId: record.reserved?.executionId,
  takeover: record.takeover && {
    fromBuildId: record.takeover.from.buildId,
    at: record.takeover.at,
  },
});

/** The schedule's row, or the refusal that there is none (or it belongs to another tenant), or that its tenant was erased. */
export async function rowOf(
  {
    application,
    store,
  }: Pick<ScheduleControlParts, "application"> & {
    readonly store: Pick<ScheduleRepository, "list">;
  },
  schedule: string,
  expectedTenantId?: string,
): Promise<ScheduleRecord> {
  const row = (await store.list(application)).find((one) => one.schedule === schedule);
  if (row === undefined || (expectedTenantId !== undefined && row.tenantId !== expectedTenantId))
    throw new ScheduleError.Unknown({ schedule });
  if (row.erasedAt !== undefined) throw new ScheduleError.TenantErased({ schedule });
  return row;
}

/** What was done to a schedule, and by whom, in the log. */
export function toldCall(
  log: FrameworkLog,
  done: { readonly code: string; readonly message: string; readonly schedule?: string },
  by: { readonly tenantId: string; readonly executionId?: string } & ScheduleCallOptions,
): void {
  const { code, message, schedule } = done;
  const { tenantId, executionId, actor } = by;
  log.info(code, message, {
    ...{ tenantId, executionId },
    attributes: {
      ...(schedule === undefined ? {} : { schedule }),
      ...(actor === undefined ? {} : { actorId: actor.id }),
      ...(actor?.orgId === undefined ? {} : { actorOrgId: actor.orgId }),
    },
  });
}

/** The operator's reason through the policies of the workflow the schedule starts; refused where nobody can mask it. */
async function maskedReason(
  { policiesOf }: ScheduleControlParts,
  { schedule, workflow, tenantId }: ScheduleRecord,
  reason: string | undefined,
): Promise<string | undefined> {
  if (reason === undefined) return undefined;
  const policies = policiesOf(workflow);
  if (policies === undefined) throw new ScheduleError.ReasonNotMaskable({ schedule, workflow });
  return maskedOperatorReason(policies, tenantId, reason);
}

/** The refusal of a store that knows the schedule no more, or its tenant erased, by the time it was asked to write. */
function assertDone(outcome: string, schedule: string): void {
  if (outcome === "unknown") throw new ScheduleError.Unknown({ schedule });
  if (outcome === "erased") throw new ScheduleError.TenantErased({ schedule });
}

/** `app.listSchedules`. */
export const schedulesIn = async ({
  application,
  store,
}: ScheduleControlParts): Promise<readonly ScheduleStatusRecord[]> =>
  (await store.list(application)).map(statusOf);

/** `app.pauseSchedule`. */
export async function pausedSchedule(
  parts: ScheduleControlParts,
  schedule: string,
  { reason, actor, tenantId: expectedTenantId }: PauseScheduleOptions,
): Promise<void> {
  const { application, store, log } = parts;
  const row = await rowOf(parts, schedule, expectedTenantId);
  const { tenantId } = row;
  operatorCallerOf("PauseScheduleOptions", tenantId, { actor });
  const masked = await maskedReason(parts, row, reason);
  assertDone(await store.pause({ application, schedule }, masked, tenantId), schedule);
  const message = `${schedule} was paused by an operator: no slot of it fires until app.resumeSchedule`;
  toldCall(log, { code: "schedule.paused", message, schedule }, { tenantId, actor });
}

/** `app.resumeSchedule`. */
export async function resumedSchedule(
  parts: ScheduleControlParts,
  schedule: string,
  { catchUp = false, actor, tenantId: expectedTenantId }: ResumeScheduleOptions,
): Promise<void> {
  const { application, store, log } = parts;
  const { tenantId } = await rowOf(parts, schedule, expectedTenantId);
  operatorCallerOf("ResumeScheduleOptions", tenantId, { actor });
  const outcome = await store.resume(
    { application, schedule },
    { catchesUp: catchUp, expectedTenantId: tenantId },
  );
  assertDone(outcome, schedule);
  if (outcome === "not-paused") return;
  const passed = catchUp
    ? "the latest slot of the pause fires now"
    : "the slots of the pause do not fire";
  const message = `${schedule} was resumed by an operator: ${passed}`;
  toldCall(log, { code: "schedule.resumed", message, schedule }, { tenantId, actor });
}

/** `app.readmitTenant`. */
export async function readmittedTenant(
  { store, log }: ScheduleControlParts,
  tenantId: string,
  { actor }: ScheduleCallOptions,
): Promise<boolean> {
  operatorCallerOf("ScheduleCallOptions", tenantId, { actor });
  const wasMarked = await store.readmitTenant(tenantId);
  const message =
    "an erased tenant was readmitted by an operator: the next declaration may give it schedules, and nothing erased comes back";
  if (wasMarked)
    toldCall(log, { code: "schedule.tenant-readmitted", message }, { tenantId, actor });
  return wasMarked;
}
