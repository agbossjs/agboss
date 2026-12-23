import { createHmac, randomBytes } from "node:crypto";
import { secretTextOf } from "./config-value.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { ControlPlaneHttpOptions } from "./options.js";
import { wasStreamFailure } from "./ndjson.js";
import type { Route, RouteContext } from "./route-types.js";
import { reachedTenantOf } from "./scope.js";

/** What an erasure's entry names of the operator in place of its id: a keyed, tenant-scoped pseudonym. */
export type Pseudonymizer = (tenantId: string, actorId: string) => string;

/** The pseudonymizer of a listener: HMAC-SHA256 under `auditKey`, else under a key made now. */
export function pseudonymizer(options: ControlPlaneHttpOptions): Pseudonymizer {
  const key =
    options.auditKey === undefined
      ? randomBytes(32)
      : secretTextOf("auditKey", options.auditKey, options.env ?? process.env);
  return (tenantId, actorId) =>
    createHmac("sha256", key).update(`${tenantId}\0${actorId}`).digest("hex").slice(0, 16);
}

/**
 * The audit of a change (#1626, ADR-0047): when a request of a mutating route is over — answered or cut off — one
 * `control.audit` entry says which action, the status, the tenant it acted in, the operator (the principal's actor,
 * never the request's) and the request's id, which the answer carries as `x-request-id`. A request the client dropped
 * is `aborted` (status `0` when nothing was answered), a stream that failed after its first line is `failed`. An erasure's
 * entry names the operator by a keyed pseudonym, not its id: its id is what a request may ask the system to forget. No entry
 * holds a body, a reason, an instruction or a selection.
 */
export function audited(
  log: FrameworkLog,
  route: Route,
  context: RouteContext,
  requestId: string,
  pseudonymOf: Pseudonymizer,
): void {
  const { res } = context;
  res.once("close", () => {
    const tenantId = reachedTenantOf(res);
    const { id } = context.principal.actor;
    const operator =
      route.isErasure === true ? { operator: pseudonymOf(tenantId ?? "", id) } : { actorId: id };
    const attributes: Record<string, string | number | boolean> = {
      action: route.audit ?? "",
      status: res.headersSent ? res.statusCode : 0,
      requestId,
      ...operator,
    };
    if (!res.writableFinished) attributes.aborted = true;
    if (wasStreamFailure(res)) attributes.failed = true;
    log.info("control.audit", `control plane: ${route.audit ?? ""}`, {
      ...(tenantId === undefined ? {} : { tenantId }),
      attributes,
    });
  });
}
