import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp } from "../app/types.js";
import { tenantGated } from "./tenant-gated-app.js";
import { keepingAlive } from "../infrastructure/clock.js";
import { outsideStep } from "../flow/runtime/outside-step.js";

/** The members that answer at once or stream: they start no pass. */
const NOT_AWAITED: ReadonlySet<string> = new Set(["resolve", "hasTool", "watchExecution"]);

/** `app`, every call of it made as from outside a step (#1894): each member there is, so a new one is covered. */
const askedOutsideSteps = (app: AnyTenantApp): AnyTenantApp => ({
  ...app,
  ...Object.fromEntries(
    Object.entries(app)
      .filter(([name, member]) => typeof member === "function" && !NOT_AWAITED.has(name))
      .map(([name, member]: [string, (...given: unknown[]) => Promise<unknown>]) => [
        name,
        (...given: unknown[]) => outsideStep(() => member(...given)),
      ]),
  ),
});

/**
 * A call the caller awaits keeps the process alive until it settles (#1093): its waits on the
 * Clock (a lease held elsewhere, a retry, the shutdown timeout) are timers that do not. The calls
 * that need a tenant are refused first when the application declares a `tenantContext` (#1324e).
 */
export const keptAlive = (tenanted: boolean, app: AnyTenantApp): AnyTenantApp =>
  askedOutsideSteps(
    tenantGated(tenanted, {
      ...app,
      execute: (start, input, ...options) =>
        keepingAlive(() => app.execute(start, input, ...options)),
      enqueue: (start, input, ...options) =>
        keepingAlive(() => app.enqueue(start, input, ...options)),
      enqueueResume: (request, options) => keepingAlive(() => app.enqueueResume(request, options)),
      simulate: (start, input, ...options) =>
        keepingAlive(() => app.simulate(start, input, ...options)),
      resume: (request, options) => keepingAlive(() => app.resume(request, options)),
      cancel: (threadId, options) => keepingAlive(() => app.cancel(threadId, options)),
      stop: (threadId, options) => keepingAlive(() => app.stop(threadId, options)),
      pause: (threadId, options) => keepingAlive(() => app.pause(threadId, options)),
      unpause: (threadId, options) => keepingAlive(() => app.unpause(threadId, options)),
      steer: (threadId, options) => keepingAlive(() => app.steer(threadId, options)),
      setPauseTimeout: (request, options) =>
        keepingAlive(() => app.setPauseTimeout(request, options)),
      reassignPause: (request, options) => keepingAlive(() => app.reassignPause(request, options)),
      recordFeedback: (request) => keepingAlive(() => app.recordFeedback(request)),
      fork: (request) => keepingAlive(() => app.fork(request)),
      liftHold: (command) => keepingAlive(() => app.liftHold(command)),
      cancelHeld: (command) => keepingAlive(() => app.cancelHeld(command)),
      eraseData: (selection, options) => keepingAlive(() => app.eraseData(selection, options)),
      cancelErasure: (jobId) => keepingAlive(() => app.cancelErasure(jobId)),
      erasureStatus: (jobId) => keepingAlive(() => app.erasureStatus(jobId)),
      exportLiveSnapshots: () => keepingAlive(() => app.exportLiveSnapshots()),
      activateBuild: (command) => keepingAlive(() => app.activateBuild(command)),
      close: (options) => keepingAlive(() => app.close(options)),
      checkReadiness: () => keepingAlive(() => app.checkReadiness()),
    }),
  );

/** The calls on a pause, each routed to the workflow its pause waits in (#942, #946). */
export const pauseCallsOf = (
  ofPause: (pauseId: string, tenantId?: string) => Promise<Pick<BuiltApp, "app">>,
): Pick<AnyTenantApp, "setPauseTimeout" | "reassignPause"> => ({
  setPauseTimeout: async (request, options) =>
    (await ofPause(request.pauseId, options?.tenantId)).app.setPauseTimeout(request, options),
  reassignPause: async (request, options) =>
    (await ofPause(request.pauseId, options?.tenantId)).app.reassignPause(request, options),
});
