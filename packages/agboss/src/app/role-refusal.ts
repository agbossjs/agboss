import { ExecutionError } from "../core/error-families/run-errors.js";
import { DEFAULT_EXECUTION_ROLE, runsForeground, type ExecutionRole } from "./execution-role.js";

/**
 * `app.unpause` on an `Ingress` instance (#1614): refused with `ExecutionError.RoleForbidden`. It answers an
 * `ExecutionOutput`, so a tree frozen at a step's edge would have to run on in this process under the tree's lease, which an
 * ingress never holds (`cancel`, `stop`, `pause` and `eraseData` only write marks and are allowed there).
 */
export function assertMayUnpause(instanceRole: ExecutionRole | undefined): void {
  const role = instanceRole ?? DEFAULT_EXECUTION_ROLE;
  if (!runsForeground(role)) throw new ExecutionError.RoleForbidden({ role, operation: "unpause" });
}
