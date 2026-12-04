import type { StepCapacity } from "../app/step-slots.js";
import { businessClockOf, leasingOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { expiryLookOf, type ExpiringWorkflow } from "./pause-expiry-look.js";
import type { PauseNoticeHub } from "./pause-notice-hub.js";
import { reminderLookOf } from "./pause-reminder-look.js";
import { pollLookOf, type PollingWorkflow } from "./pause-poll-look.js";
import { resendLookOf, type ResendingWorkflow } from "./pause-resend-look.js";
import { startPauseTimers, type PauseTimers } from "./pause-timers.js";
import { buildLookOf } from "./build-look.js";
import type { OwnBuild } from "../app/own-build.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";

/** One workflow of the instance, as the reminder look needs it: whether this build may continue a pause of its trees (#1465). */
export interface GatedWorkflow {
  readonly canContinue: (pause: PauseRecord) => Promise<boolean>;
}

/**
 * The pause timers of an application instance (#940, #941, #942): one loop whose looks are the delivery
 * of pause notices, the expiry of the pauses whose deadline passed, the new sends of reassigned pauses
 * (#946), the polls of channels that ask their system (#1492) and the reminders before it — started now, stopped by the
 * instance's `interruption`.
 */
export function instanceTimersOf(
  parts: {
    readonly infrastructure: Infrastructure;
    readonly log: FrameworkLog;
    readonly notices: PauseNoticeHub;
    /** The instance's step slots (#332): the expiries in flight are capped by them. */
    readonly stepSlots?: StepCapacity | undefined;
    /** The instance's build (#1465): its liveness row, and the executions no live build can continue. */
    readonly ownBuild?: OwnBuild | undefined;
  },
  workflows: readonly (ExpiringWorkflow & ResendingWorkflow & PollingWorkflow & GatedWorkflow)[],
  signal: AbortSignal,
): PauseTimers {
  const { log, notices, stepSlots, ownBuild } = parts;
  // the loop ticks on the business time, as what its looks read as the time of a pause (a deadline, a
  // reminder, a resend) does: an eval's `passTime` (#886) moves both, and the due looks run at once. Their
  // leases stay on the runtime's (#884)
  const { infrastructure: running } = parts;
  const infrastructure: Infrastructure = {
    ...running,
    clock: businessClockOf(running),
    leasing: leasingOf(running),
  };
  return startPauseTimers({
    clock: infrastructure.clock,
    log,
    signal,
    looks: [
      // first: what no live build can continue is held before the expiry look can expire it (#1465)
      ...(ownBuild === undefined ? [] : [buildLookOf(ownBuild, infrastructure, log)]),
      { name: "notices", run: () => notices.look() },
      expiryLookOf(infrastructure, log, workflows, signal, stepSlots),
      resendLookOf(infrastructure, log, workflows, signal),
      pollLookOf(infrastructure, log, workflows, signal),
      reminderLookOf(
        infrastructure,
        log,
        {
          bundles: new Set(workflows.map((one) => one.deps.config.name)),
          canContinue: new Map(workflows.map((one) => [one.deps.config.name, one.canContinue])),
          recipientsOf: (pause) => notices.recipientsOf(pause),
          delivered: () => {
            notices.delivered();
          },
        },
        signal,
      ),
    ],
  });
}
