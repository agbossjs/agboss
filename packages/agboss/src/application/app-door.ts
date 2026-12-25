import { assertAppCallOutsideRunOnce } from "../app/idempotency-scope.js";
import { assertNotForUndo } from "../app/for-undo.js";
import type { AnyTenantApp } from "../app/types.js";
import { outsideStep } from "../flow/runtime/outside-step.js";

/**
 * The one door every call of an application comes through (#1894): a request, a channel, a schedule, the mesh, and a step
 * or a hook of an execution. What its caller is in the middle of is settled here, before anything is read.
 */

/** What a method of the application does to an execution. */
enum AppCall {
  /** Starts, answers or changes one, or erases what was kept of one: refused inside `Idempotency.runOnce`. */
  Acts = "acts",
  /** Reads, or serves the instance itself. */
  Reads = "reads",
  /** Answers at once, or streams: it is no promise and starts no pass. */
  Direct = "direct",
}

/** The names of the application's methods. */
type AppMethod = {
  [K in keyof AnyTenantApp]: AnyTenantApp[K] extends (...given: never[]) => unknown ? K : never;
}[keyof AnyTenantApp];

/** Every method of the application: a new one does not compile until it is said here what it does. */
const METHODS: Readonly<Record<AppMethod, AppCall>> = {
  execute: AppCall.Acts,
  simulate: AppCall.Acts,
  // the root queue is durable with a business key of its own: it is no outbox of the caller's transaction
  enqueue: AppCall.Acts,
  enqueueResume: AppCall.Acts,
  resume: AppCall.Acts,
  fork: AppCall.Acts,
  cancel: AppCall.Acts,
  stop: AppCall.Acts,
  pause: AppCall.Acts,
  unpause: AppCall.Acts,
  steer: AppCall.Acts,
  setPauseTimeout: AppCall.Acts,
  reassignPause: AppCall.Acts,
  liftHold: AppCall.Acts,
  cancelHeld: AppCall.Acts,
  settleOutboundCall: AppCall.Acts,
  recordFeedback: AppCall.Acts,
  eraseData: AppCall.Acts,
  cancelErasure: AppCall.Acts,
  activateBuild: AppCall.Acts,
  // of an operator, as `activateBuild` is: they decide what the schedules start, and `triggerScheduleNow` queues a run
  pauseSchedule: AppCall.Acts,
  resumeSchedule: AppCall.Acts,
  triggerScheduleNow: AppCall.Acts,
  readmitTenant: AppCall.Acts,
  erasureStatus: AppCall.Reads,
  getExecution: AppCall.Reads,
  getStatusHistory: AppCall.Reads,
  listExecutions: AppCall.Reads,
  listPauses: AppCall.Reads,
  listHeld: AppCall.Reads,
  listSchedules: AppCall.Reads,
  auditLogOf: AppCall.Reads,
  outboundCallsOf: AppCall.Reads,
  pendingOutboundCallsOf: AppCall.Reads,
  executionExpectations: AppCall.Reads,
  readClusterDemand: AppCall.Reads,
  exportLiveSnapshots: AppCall.Reads,
  checkLiveness: AppCall.Reads,
  checkReadiness: AppCall.Reads,
  flushLogs: AppCall.Reads,
  close: AppCall.Reads,
  resolve: AppCall.Direct,
  hasTool: AppCall.Direct,
  watchExecution: AppCall.Direct,
};

type Method = (...given: unknown[]) => Promise<unknown>;

/** `method`, refused inside a `runOnce` when it acts, and made as from outside every step. */
const doorOf =
  (name: string, call: AppCall, method: Method): Method =>
  async (...given) => {
    if (call === AppCall.Acts) {
      assertAppCallOutsideRunOnce(name);
      assertNotForUndo(`app.${name}`);
    }
    return outsideStep(() => method(...given));
  };

/** `app`, each of its calls through the door. */
export const throughTheDoor = (app: AnyTenantApp): AnyTenantApp => ({
  ...app,
  ...Object.fromEntries(
    Object.entries(METHODS)
      .filter(([, call]) => call !== AppCall.Direct)
      .map(([name, call]) => [name, doorOf(name, call, Reflect.get(app, name) as Method)]),
  ),
});
