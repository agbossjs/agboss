import type { BuiltApp } from "../app/create-app.js";
import type { EnqueuedExecution } from "../app/enqueue-types.js";
import { operatorCallerOf } from "../app/operator-caller.js";
import { rowOf, toldCall } from "../app/schedule-commands.js";
import type { TriggerScheduleOptions } from "../app/schedule-control-types.js";
import { isRootLive, rootStoresOf } from "../app/scheduled-root-look.js";
import { assertedTriggerKey } from "../app/triggered-root.js";
import { ScheduleError } from "../core/error-families/schedule-errors.js";
import { definedOf } from "../infrastructure/clock.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ScheduleRecord } from "../infrastructure/schedule.repository.js";
import { tenantIdOfSchedule, type DeclaredSchedule } from "../schedules/declared-schedule.js";
import { zoneOf } from "../schedules/schedule-cadence.js";
import { evaluationTimeOf } from "../schedules/schedule-timeout.js";
import type { AssembledApplication } from "./assemble.js";
import { declaredSchedulesOf } from "./declared-schedules.js";

/** `app.triggerScheduleNow` (#1615): a run beside the slots, loaded with the first call. */

export interface ScheduleTriggerParts {
  readonly assembled: AssembledApplication;
  readonly workflows: readonly BuiltApp[];
  readonly infrastructure: Pick<
    Infrastructure,
    "schedules" | "rootQueue" | "records" | "clock" | "businessClock"
  >;
  readonly log: FrameworkLog;
}

/** The row as an operator may start it: there, of the expected tenant, its tenant not erased, enabled, and of the tenant this build declares it for. */
async function startableRow(
  { assembled, infrastructure }: ScheduleTriggerParts,
  schedule: string,
  declared: DeclaredSchedule | undefined,
  expectedTenantId?: string,
): Promise<ScheduleRecord> {
  const row = await rowOf(
    { application: assembled.name, store: infrastructure.schedules },
    schedule,
    expectedTenantId,
  );
  if (!row.isEnabled || declared?.meta.enabled === false)
    throw new ScheduleError.Disabled({ schedule });
  // a newer build moved it to another tenant: a run of this build's would write the data of the one it left
  if (declared === undefined || tenantIdOfSchedule(declared.meta) !== row.tenantId)
    throw new ScheduleError.NotDeclared({ schedule });
  return row;
}

/** The input of a run of now, made inside the schedule's own time. */
async function inputNow(
  { infrastructure }: ScheduleTriggerParts,
  declared: DeclaredSchedule,
): Promise<unknown> {
  const { meta } = declared;
  const now = businessClockOf(infrastructure).now();
  const time = evaluationTimeOf(infrastructure.clock, meta.timeout, new AbortController().signal);
  const tick = {
    ...{ scheduleName: meta.name, scheduledFor: now, firedAt: now, timeZone: zoneOf(meta) },
    ...{ isBufferedCatchUp: false, isManual: true },
  };
  try {
    return await time.run(() => declared.inputOf(tick));
  } finally {
    time.release();
  }
}

/**
 * The run named as the schedule's active one when no other is going, so that its overlap policy waits for it. The run is queued by
 * now: whatever fails here is said and never thrown, for an operator who is told of a failure starts it once more. A tenant erased
 * meanwhile has no schedule any more that could start beside it; like one of `app.enqueue`, a run queued just before the erasure
 * may still begin, and is erased with the tenant.
 */
async function namedActive(
  { assembled, infrastructure, log }: ScheduleTriggerParts,
  schedule: string,
  { tenantId, executionId }: EnqueuedExecution,
): Promise<void> {
  const { name: application } = assembled;
  const { schedules } = infrastructure;
  const stores = rootStoresOf(infrastructure);
  try {
    // a repeated call may be answered a run that is over
    if (!(await isRootLive(stores, { tenantId, executionId }))) return;
    const { activeExecutionId: instead } = await rowOf({ application, store: schedules }, schedule);
    const isOtherLive =
      instead !== undefined && (await isRootLive(stores, { tenantId, executionId: instead }));
    if (!isOtherLive)
      await schedules.nameActive({ application, schedule }, { tenantId, executionId, instead });
  } catch (error) {
    if (error instanceof ScheduleError.TenantErased) return;
    log.warn(
      "schedule.trigger-unnamed",
      `${schedule}: the run an operator started is queued, and a slot that comes due may start beside it: ${String(error)}`,
      { tenantId, executionId, attributes: { schedule } },
    );
  }
}

export async function triggeredSchedule(
  parts: ScheduleTriggerParts,
  schedule: string,
  { idempotencyKey, actor, tenantId: expectedTenantId }: TriggerScheduleOptions,
): Promise<EnqueuedExecution> {
  const { assembled, workflows, log } = parts;
  const declared = declaredSchedulesOf(assembled, workflows).get(schedule);
  const { tenantId } = await startableRow(parts, schedule, declared, expectedTenantId);
  operatorCallerOf("TriggerScheduleOptions", tenantId, { actor });
  const { meta, workflow } = definedOf(declared, "a startable schedule is declared");
  const built = definedOf(
    workflows.find((one) => one.deps.config.name === workflow),
    "each workflow of a schedule is built",
  );
  assertedTriggerKey(built.deps, idempotencyKey);
  const input = await inputNow(parts, definedOf(declared, "a startable schedule is declared"));
  // the input may have taken its time: what was disabled, erased or moved meanwhile is not started
  await startableRow(parts, schedule, declared, tenantId);
  const roots = await built.scheduled();
  const run = await roots.trigger({
    ...{ application: assembled.name, schedule, idempotencyKey },
    ...{ start: meta.start, tenant: meta.tenant, input },
  });
  await namedActive(parts, schedule, run);
  const { executionId, deduplicated } = run;
  const message = deduplicated
    ? `${schedule}: an operator asked again for a run that was started before under the same key`
    : `${schedule}: a run was started by an operator`;
  toldCall(
    log,
    { code: "schedule.triggered", message, schedule },
    { tenantId, executionId, actor },
  );
  return run;
}
