import type { ExecutionRole } from "../app/execution-role.js";
import type { AuditLogWriter } from "../app/execution-leases.js";
import type { OwnBuild } from "../app/own-build.js";
import type { QuotaSkip } from "../app/remote/queue-fairness-wiring.js";
import type { StepHolds } from "../app/step-slots.js";
import type { ExecutionObserverManager } from "../core/observer-manager.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ErasureResume } from "../infrastructure/erasure-look.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { RecoverySweep } from "../infrastructure/recovery.js";
import type { ScheduleMetered } from "../metrics/schedule-meters.js";
import type { GracefulStop } from "./graceful-stop.js";
import type { ReflectionLifeParts } from "./instance-reflection.js";
import type { StepsAtStop } from "./instance-steps.js";
import type { InstanceTimerParts } from "./instance-timers.js";
import type { InstanceExperiments } from "./instance-experiments.js";
import type { IsolatedParts } from "./instance-surface.js";
import type { PauseNoticeHub } from "./pause-notice-hub.js";
import type { PauseTimers } from "./pause-timers.js";
import type { WakeRefuser } from "./wake-refuser.js";

/** What an instance is made of; the hold policy's parts (#1552) as the timers take them. */
export interface InstanceParts
  extends
    Pick<
      InstanceTimerParts,
      "build" | "holdPolicy" | "onHoldPolicyAction" | "pendingCallWarningAfter"
    >,
    ScheduleMetered {
  readonly created: readonly unknown[];
  readonly infrastructure: Infrastructure;
  readonly log: FrameworkLog;
  /** Counts a claim a tenant's cap skipped (#1616); none without a meter provider. */
  readonly onQuotaSkip?: ((skip: QuotaSkip) => void) | undefined;
  /** The instance's step slots (#332): its sweep recovers only into free ones. */
  readonly stepSlots?: StepHolds | undefined;
  /** The instance's build (#1465): its liveness and the executions no live build can continue. */
  readonly ownBuild?: OwnBuild | undefined;
  /** What an isolated worker's fork and its supervisor need (#1286b). */
  readonly isolated?: IsolatedParts | undefined;
  /** The instance's running step bodies at its stop (#367). */
  readonly stepsAtStop: StepsAtStop;
  /** The instance's log pipeline (#1610). */
  readonly logs?: { close(deadline: AbortSignal): Promise<void> } | undefined;
  /** What records the instance's ended runs for reflection (#1664); absent when its application records nothing. */
  readonly reflection?: ReflectionLifeParts["reflection"];
  /** Which duties the instance runs (#1614); default `All`. */
  readonly role?: ExecutionRole | undefined;
  /** Whether it is a canary (#1665): its sweep and timers move only the trees its build took last. */
  readonly isCanary?: boolean | undefined;
  /** The instance's online experiments (#1665): the sets of their profiles stop with it. */
  readonly experiments?: InstanceExperiments | undefined;
  /** The instance's audit log (#501): its remote children's takeovers and hand-overs. */
  readonly auditLog?: AuditLogWriter;
  /** The instance's pause notices (#940): the pause timers' look, and the fast path's looks. */
  readonly notices: PauseNoticeHub;
  /** The application's observers: told of the retention sweep's looks (`onTtlSweep`). */
  readonly observer?: ExecutionObserverManager | undefined;
}

/** The instance's recovery sweep and graceful stop. */
export interface InstanceStop {
  readonly stop: GracefulStop;
  readonly sweep: RecoverySweep;
  readonly timers: PauseTimers;
  readonly erasures: { resume: ErasureResume };
  readonly refuser: WakeRefuser;
  /** Why the instance's workers did not start (#1609): its probes report it, `undefined` while they did. */
  readonly workerFailure: () => string | undefined;
}
