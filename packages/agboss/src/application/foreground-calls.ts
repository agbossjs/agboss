import { runsForeground, type ExecutionRole } from "../app/execution-role.js";
import type { AnyTenantApp } from "../app/types.js";
import { ExecutionError } from "../core/error-families/run-errors.js";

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
