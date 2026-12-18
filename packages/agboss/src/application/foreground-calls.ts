import { runsForeground, type ExecutionRole } from "../app/execution-role.js";
import type { AnyTenantApp } from "../app/types.js";
import { ExecutionError } from "../core/error-families/run-errors.js";

/** An `Ingress` instance runs no execution in its process (#1614): `execute` and `resume` are refused before anything is read. */
function refusedOnIngress(role: ExecutionRole, operation: "execute" | "resume"): void {
  if (!runsForeground(role)) throw new ExecutionError.RoleForbidden({ role, operation });
}

/** `execute` and `resume` of an instance with `role`: refused on an `Ingress` one. */
export const foregroundOf = (
  role: ExecutionRole,
  calls: Pick<AnyTenantApp, "execute" | "resume">,
): Pick<AnyTenantApp, "execute" | "resume"> => ({
  execute: (...call) => {
    refusedOnIngress(role, "execute");
    return calls.execute(...call);
  },
  resume: (...call) => {
    refusedOnIngress(role, "resume");
    return calls.resume(...call);
  },
});
