import { runsForeground, type ExecutionRole } from "../app/execution-role.js";
import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp } from "../app/types.js";
import type { Class } from "../components/injection.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { RecoverySweep } from "../infrastructure/recovery.js";

/** The calls that run an execution in the process of the instance. */
type ForegroundCalls = Pick<AnyTenantApp, "execute" | "resume" | "simulate">;

/** An `Ingress` instance runs no execution in its process (#1614): `execute`, `simulate` and `resume` are refused before anything is read. */
function refusedOnIngress(role: ExecutionRole, operation: "execute" | "resume" | "simulate"): void {
  if (!runsForeground(role)) throw new ExecutionError.RoleForbidden({ role, operation });
}

/** `execute`, `simulate` and `resume` of an instance with `role`: refused on an `Ingress` one. */
export const foregroundOf = (role: ExecutionRole, calls: ForegroundCalls): ForegroundCalls => ({
  execute: (...call) => {
    refusedOnIngress(role, "execute");
    return calls.execute(...call);
  },
  simulate: (...call) => {
    refusedOnIngress(role, "simulate");
    return calls.simulate(...call);
  },
  resume: (...call) => {
    refusedOnIngress(role, "resume");
    return calls.resume(...call);
  },
});

/**
 * `enqueue` and `enqueueResume` take no lease and run no step of the call: every role may call them (#1614). An instance that
 * also runs the background is woken for the answered tree directly: a person who pressed a button waits for no sweep.
 */
export const intakeOf = (
  starts: ReadonlyMap<Class, BuiltApp>,
  first: BuiltApp,
  ofPause: (pauseId: string, tenantId?: string) => Promise<BuiltApp>,
  wake: RecoverySweep["wake"],
): Pick<AnyTenantApp, "enqueue" | "enqueueResume"> => ({
  enqueue: (start, input, ...options) =>
    (starts.get(start) ?? first).app.enqueue(start, input, ...options),
  enqueueResume: async (request, options) => {
    const workflow = await ofPause(request.pauseId, options?.tenantId);
    const recorded = await workflow.app.enqueueResume(request, options);
    wake(recorded);
    return recorded;
  },
});
