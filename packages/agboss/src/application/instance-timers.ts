import type { StepCapacity } from "../app/step-slots.js";
import { businessClockOf, leasingOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { expiryLookOf, type ExpiringWorkflow } from "./pause-expiry-look.js";
import type { PauseNoticeHub } from "./pause-notice-hub.js";
import { reminderLookOf } from "./pause-reminder-look.js";
import { pollLookOf, type PollingWorkflow } from "./pause-poll-look.js";
import { resendLookOf, type ResendingWorkflow } from "./pause-resend-look.js";
import type { PauseReflection } from "./pause-reflection.js";
import { startPauseTimers, type PauseTimers } from "./pause-timers.js";
import { buildLookOf } from "./build-look.js";
import type { OwnBuild } from "../app/own-build.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { AuditLogWriter } from "../app/execution-leases.js";
import type { StartedBuild } from "../manifest/build-status.js";
import type { HoldPolicy } from "./hold-policy.js";
import type { HoldPolicyActionRecord } from "./hold-policy-look.js";
import type { HoldPolicyParts, HoldWorkflowParts } from "./hold-policy-wiring.js";
import type { InstanceExperiments } from "./instance-experiments.js";
import { claimsOf } from "./instance-claims.js";
import { leavePauseOf } from "./left-work.js";
import { waitingLookOf } from "./waiting-look.js";
import type { WakeRefuser } from "./wake-refuser.js";
import type { TimerLook } from "./pause-timers.js";
import type { Milliseconds } from "../units/index.js";

/** One workflow of the instance, as the reminder look needs it: whether this build may continue a pause of its trees (#1465). */
export interface GatedWorkflow {
  readonly canContinue: (pause: PauseRecord) => Promise<boolean>;
}

/** What the pause timers of an instance are made of. */
export interface InstanceTimerParts {
  readonly infrastructure: Infrastructure;
  readonly log: FrameworkLog;
  readonly notices: PauseNoticeHub;
  /** What the instance keeps of work it looked at and did not do (#786). */
  readonly refuser?: WakeRefuser | undefined;
  /** The instance's step slots (#332): the expiries in flight are capped by them. */
  readonly stepSlots?: StepCapacity | undefined;
  /** The instance's build (#1465): its liveness row, and the executions no live build can continue. */
  readonly ownBuild?: OwnBuild | undefined;
  /** The instance's checked manifest (#1461): what lifts a tree held for a model snapshot (#1552). */
  readonly build?: StartedBuild | undefined;
  /** The instance's audit log: a takeover by the hold policy is recorded like any other (#1552). */
  readonly auditLog?: AuditLogWriter | undefined;
  /** The instance's online experiments (#1665): a held tree is lifted only by an instance that may move it. */
  readonly experiments?:
    Pick<InstanceExperiments, "canMove" | "watch" | "candidates" | "pinnedProfiles"> | undefined;
  /** Whether it is a canary (#1665). */
  readonly isCanary?: boolean | undefined;
  /** `@Application({ holdPolicy })` (#1552). */
  readonly holdPolicy?: HoldPolicy | undefined;
  /** What the reflection rollups are told of the instance's pauses (#1664); absent when it records none. */
  readonly pauseReflection?: PauseReflection | undefined;
  /** `@Application({ pendingCallWarningAfter })` (#1843). */
  readonly pendingCallWarningAfter?: Milliseconds | undefined;
  /** Counts what the hold policy did (`agboss.instance.holds.policy_actions`); none without a meter. */
  readonly onHoldPolicyAction?: ((record: HoldPolicyActionRecord) => void) | undefined;
}

/**
 * The pause timers of an application instance (#940, #941, #942): one loop whose looks are the delivery
 * of pause notices, the expiry of the pauses whose deadline passed, the new sends of reassigned pauses
 * (#946), the polls of channels that ask their system (#1492) and the reminders before it — started now, stopped by the
 * instance's `interruption`.
 */
export function instanceTimersOf(
  parts: InstanceTimerParts,
  workflows: readonly (ExpiringWorkflow &
    ResendingWorkflow &
    PollingWorkflow &
    GatedWorkflow &
    HoldWorkflowParts)[],
  signal: AbortSignal,
): PauseTimers {
  const { log, notices, stepSlots } = parts;
  // the loop ticks on the business time, as what its looks read as the time of a pause (a deadline, a
  // reminder, a resend) does: an eval's `passTime` (#886) moves both, and the due looks run at once. Their
  // leases stay on the runtime's (#884)
  const leave = leavePauseOf(parts.refuser);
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
      ...builtLooksOf(parts, infrastructure),
      { name: "notices", run: () => notices.look() },
      expiryLookOf(infrastructure, log, workflows, signal, { capacity: stepSlots, leave }),
      resendLookOf(infrastructure, log, workflows, signal, leave),
      pollLookOf(infrastructure, log, workflows, signal, leave),
      reminderLookOf(
        infrastructure,
        log,
        {
          bundles: new Set(workflows.map((one) => one.deps.config.name)),
          canContinue: new Map(workflows.map((one) => [one.deps.config.name, one.canContinue])),
          recipientsOf: (pause) => notices.recipientsOf(pause),
          leave,
          delivered: () => {
            notices.delivered();
          },
          reminded: parts.pauseReflection?.stalled,
        },
        signal,
      ),
      ...stalledLooksOf(parts, infrastructure, workflows),
      ...waitingLooksOf(parts, infrastructure, workflows, signal),
      // last (#1552): its code loads with its first tick, which must not delay the notices and expiries of that tick
      ...holdPolicyLooksOf(parts, infrastructure, workflows),
      ...(parts.experiments === undefined ? [] : [parts.experiments.watch()]),
      pendingCallLookLazy(parts),
    ],
  });
}

/** The builds look (#1465): what no live build can continue is held before the expiry look can expire it; none without a build. */
const builtLooksOf = (
  parts: InstanceTimerParts,
  infrastructure: Infrastructure,
): readonly TimerLook[] =>
  parts.ownBuild === undefined ? [] : [buildLookOf(parts.ownBuild, infrastructure, parts.log)];

/** The look for stalled pauses (#1664) of an instance that records reflection, its code loaded with its first tick. */
function stalledLooksOf(
  { pauseReflection }: InstanceTimerParts,
  infrastructure: Infrastructure,
  workflows: readonly ExpiringWorkflow[],
): readonly TimerLook[] {
  if (pauseReflection === undefined) return [];
  const bundles = new Set(workflows.map((one) => one.deps.config.name));
  let look: Promise<TimerLook> | undefined;
  const run = async (): Promise<void> => {
    look ??= lazyLoad(import("./pause-stalled-look.js")).then(({ stalledLookOf }) =>
      stalledLookOf(infrastructure, pauseReflection, bundles),
    );
    await (await look).run();
  };
  return [{ name: "stalled-pauses", run }];
}

/** The look at the rows no claim of this instance takes (#786); none without a build, whose pool it speaks for, and none for a canary. */
const waitingLooksOf = (
  parts: InstanceTimerParts,
  infrastructure: Infrastructure,
  workflows: readonly ExpiringWorkflow[],
  signal: AbortSignal,
): readonly TimerLook[] => {
  const { ownBuild, refuser, notices, isCanary } = parts;
  // a refusal speaks for the whole build: what a canary (#1665) leaves, a primary instance of its build would take
  if (ownBuild === undefined || refuser === undefined || isCanary === true) return [];
  return [
    waitingLookOf({
      infrastructure,
      leases: leasingOf(infrastructure).repository,
      own: ownBuild,
      claims: claimsOf(parts),
      refuser,
      workflows: new Set(workflows.map((one) => one.deps.config.name)),
      recipients: () => notices.recipients(),
      signal,
    }),
  ];
};

/** The hold policy's look (#1552) of an instance with a build: it acts on what is held, in the same tick. */
function holdPolicyLooksOf(
  parts: InstanceTimerParts,
  infrastructure: Infrastructure,
  workflows: readonly HoldWorkflowParts[],
): readonly TimerLook[] {
  const { ownBuild, log } = parts;
  if (ownBuild === undefined) return [];
  const policy: HoldPolicyParts = {
    ownBuild,
    build: parts.build,
    infrastructure,
    log,
    application: parts.holdPolicy,
    auditLog: parts.auditLog,
    canMove: parts.experiments?.canMove,
    onAction: parts.onHoldPolicyAction,
  };
  return [holdPolicyLookLazy(policy, workflows)];
}

/** The hold policy's look (#1552), its code loaded with its first tick: the root import loads none of it. */
function holdPolicyLookLazy(
  parts: HoldPolicyParts,
  workflows: readonly HoldWorkflowParts[],
): TimerLook {
  let look: Promise<TimerLook> | undefined;
  return {
    name: "hold-policy",
    run: async () => {
      look ??= lazyLoad(import("./hold-policy-wiring.js")).then(({ holdPolicyLookFor }) =>
        holdPolicyLookFor(parts, workflows),
      );
      await (await look).run();
    },
  };
}

/** The look at the calls of unknown outcome (#1843), on the clock their attempts are stamped by; its code loaded with its first tick. */
function pendingCallLookLazy(parts: InstanceTimerParts): TimerLook {
  const { infrastructure, log, pendingCallWarningAfter: after } = parts;
  const { outboundCalls, clock } = infrastructure;
  let look: Promise<TimerLook> | undefined;
  return {
    name: "pending-calls",
    run: async () => {
      look ??= lazyLoad(import("./pending-call-look.js")).then(({ pendingCallLookOf }) =>
        pendingCallLookOf({ outboundCalls, clock, log, after }),
      );
      await (await look).run();
    },
  };
}
