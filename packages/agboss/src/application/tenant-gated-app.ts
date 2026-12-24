import type { AnyTenantApp } from "../app/types.js";
import { checkedTenant, TenantOperation } from "../app/tenant-gate.js";

/**
 * The tenant gate of an application instance's `App` (#1324e). An application that declares a
 * `tenantContext` serves many tenants, so a call that needs one and names none is refused at its
 * entry with `ValidationError.TenantRequired` — before the call routes to a workflow or reads any
 * store, so a missing tenant is never run as `"default"` and never shows up as a `NotFound`. An
 * application without one passes every call through: its one tenant is `"default"`.
 */

/** The `tenantId` a call's `tenant` values carry, when they are an object that has one (unchecked). */
const tenantIdOfValues = (tenant: unknown): unknown =>
  typeof tenant === "object" && tenant !== null
    ? (tenant as { readonly tenantId?: unknown }).tenantId
    : undefined;

/** The `tenantId` of a call's options, when they are an object that has one (unchecked). */
const tenantIdOf = (options: unknown): unknown =>
  typeof options === "object" && options !== null
    ? (options as { readonly tenantId?: unknown }).tenantId
    : undefined;

/** What the gate refuses a call for: the operation, and the tenant it names. */
type Need = (operation: TenantOperation, named: unknown) => void;

/** `app.simulate` (#1620) is an execution as far as the tenant goes. */
const simulateOf = (app: AnyTenantApp, need: Need): Pick<AnyTenantApp, "simulate"> => ({
  simulate: async (start, input, ...options) => {
    const given = options[0] as { readonly tenant?: unknown } | undefined;
    need(TenantOperation.Execute, tenantIdOfValues(given?.tenant));
    return app.simulate(start, input, ...options);
  },
});

/** The calls of `app` on one thing, gated. */
const pointCallsOf = (app: AnyTenantApp, need: Need): Partial<AnyTenantApp> => ({
  execute: async (start, input, ...options) => {
    const given = options[0] as { readonly tenant?: unknown } | undefined;
    need(TenantOperation.Execute, tenantIdOfValues(given?.tenant));
    return app.execute(start, input, ...options);
  },
  resume: async (request, options) => {
    need(TenantOperation.Resume, tenantIdOf(options));
    return app.resume(request, options);
  },
  cancel: async (threadId, options) => {
    need(TenantOperation.Cancel, tenantIdOf(options));
    return app.cancel(threadId, options);
  },
  stop: async (threadId, options) => {
    need(TenantOperation.Stop, tenantIdOf(options));
    return app.stop(threadId, options);
  },
  pause: async (threadId, options) => {
    need(TenantOperation.Pause, tenantIdOf(options));
    return app.pause(threadId, options);
  },
  unpause: async (threadId, options) => {
    need(TenantOperation.Unpause, tenantIdOf(options));
    return app.unpause(threadId, options);
  },
  setPauseTimeout: async (request, options) => {
    need(TenantOperation.SetPauseTimeout, tenantIdOf(options));
    return app.setPauseTimeout(request, options);
  },
  reassignPause: async (request, options) => {
    need(TenantOperation.ReassignPause, tenantIdOf(options));
    return app.reassignPause(request, options);
  },
  getExecution: async (executionId, options) => {
    need(TenantOperation.GetExecution, tenantIdOf(options));
    return app.getExecution(executionId, options);
  },
  getStatusHistory: async (threadId, options) => {
    need(TenantOperation.GetStatusHistory, tenantIdOf(options));
    return app.getStatusHistory(threadId, options);
  },
});

/** The calls on an execution the history keeps, gated: feedback on it (#1030) and a fork of it (#1621). */
const keptCallsOf = (app: AnyTenantApp, need: Need): Partial<AnyTenantApp> => ({
  recordFeedback: async (request) => {
    need(TenantOperation.RecordFeedback, tenantIdOf(request));
    return app.recordFeedback(request);
  },
  fork: async (request) => {
    need(TenantOperation.Fork, tenantIdOf(request));
    return app.fork(request);
  },
});

/** The calls that take work in without running it (#1614), gated: a root names its tenant in its `tenant` values, an answer by `tenantId`. */
const intakeOf = (app: AnyTenantApp, need: Need): Partial<AnyTenantApp> => ({
  enqueue: async (start, input, ...options) => {
    const given = options[0] as { readonly tenant?: unknown } | undefined;
    need(TenantOperation.Enqueue, tenantIdOfValues(given?.tenant));
    return app.enqueue(start, input, ...options);
  },
  enqueueResume: async (request, options) => {
    need(TenantOperation.EnqueueResume, tenantIdOf(options));
    return app.enqueueResume(request, options);
  },
});

/** An operator's directive (#1529), gated: it names the tenant of the thread it steers. */
function steerOf(app: AnyTenantApp, need: Need): Partial<AnyTenantApp> {
  return {
    steer: async (threadId, options) => {
      need(TenantOperation.Steer, tenantIdOf(options));
      return app.steer(threadId, options);
    },
  };
}

/** What an operator does to a tenant's data, gated. */
const operatorWritesOf = (app: AnyTenantApp, need: Need): Partial<AnyTenantApp> => ({
  eraseData: async (selection, options) => {
    need(TenantOperation.EraseData, tenantIdOf(selection));
    return app.eraseData(selection, options);
  },
  settleOutboundCall: async (request) => {
    need(TenantOperation.SettleOutboundCall, tenantIdOf(request));
    return app.settleOutboundCall(request);
  },
});

/** The reads of `app` over a tenant's data, gated. */
const readsOf = (app: AnyTenantApp, need: Need): Partial<AnyTenantApp> => ({
  listExecutions: async (query) => {
    const { allTenants } = (query ?? {}) as { readonly allTenants?: unknown };
    if (allTenants !== true) need(TenantOperation.ListExecutions, tenantIdOf(query));
    return app.listExecutions(query);
  },
  listPauses: async (query) => {
    const { allTenants } = (query ?? {}) as { readonly allTenants?: unknown };
    if (allTenants !== true) need(TenantOperation.ListPauses, tenantIdOf(query));
    return app.listPauses(query);
  },
  listHeld: async (query) => {
    const { allTenants } = (query ?? {}) as { readonly allTenants?: unknown };
    if (allTenants !== true) need(TenantOperation.ListHeld, tenantIdOf(query));
    return app.listHeld(query);
  },
  liftHold: async (command) => {
    const { allTenants } = (command ?? {}) as { readonly allTenants?: unknown };
    if (allTenants !== true) need(TenantOperation.LiftHold, tenantIdOf(command));
    return app.liftHold(command);
  },
  cancelHeld: async (command) => {
    const { allTenants } = (command ?? {}) as { readonly allTenants?: unknown };
    if (allTenants !== true) need(TenantOperation.CancelHeld, tenantIdOf(command));
    return app.cancelHeld(command);
  },
  auditLogOf: async (tree) => {
    need(TenantOperation.AuditLogOf, tenantIdOf(tree));
    return app.auditLogOf(tree);
  },
  // an iterable: the tenant is checked when the first event is asked for, as a rejection of that read
  watchExecution: async function* (rootExecutionId, options) {
    need(TenantOperation.WatchExecution, tenantIdOf(options));
    yield* app.watchExecution(rootExecutionId, options);
  },
  outboundCallsOf: async (tree) => {
    need(TenantOperation.OutboundCallsOf, tenantIdOf(tree));
    return app.outboundCallsOf(tree);
  },
  pendingOutboundCallsOf: async (query) => {
    need(TenantOperation.PendingOutboundCallsOf, tenantIdOf(query));
    return app.pendingOutboundCallsOf(query);
  },
});

/** `app`, its calls that need a tenant refused first when the application `tenanted` names none. */
export function tenantGated(tenanted: boolean, app: AnyTenantApp): AnyTenantApp {
  if (!tenanted) return app;
  const need: Need = (operation, named) => {
    checkedTenant(true, operation, named);
  };
  return {
    ...app,
    ...pointCallsOf(app, need),
    ...keptCallsOf(app, need),
    ...simulateOf(app, need),
    ...steerOf(app, need),
    ...operatorWritesOf(app, need),
    ...readsOf(app, need),
    ...intakeOf(app, need),
  };
}
