import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { Route, RouteContext } from "./route-types.js";
import { reachedTenantOf } from "./scope.js";

/**
 * The audit of a change (#1626, ADR-0047): when a request of a mutating route has been answered — went through, refused for
 * its role or its tenant, failed — one `control.audit` entry says which action, the status, the tenant it acted in, the
 * operator (the principal's actor, never the request's) and the request's id, which the answer carries as `x-request-id`.
 * An erasure's entry never names the actor: its id is what a request may ask the system to forget. No entry holds a
 * body, a reason, an instruction or a selection.
 */
export function audited(
  log: FrameworkLog,
  route: Route,
  context: RouteContext,
  requestId: string,
): void {
  context.res.once("finish", () => {
    const tenantId = reachedTenantOf(context.res);
    const actor = route.isErasure === true ? {} : { actorId: context.principal.actor.id };
    log.info("control.audit", `control plane: ${route.audit ?? ""}`, {
      ...(tenantId === undefined ? {} : { tenantId }),
      attributes: {
        action: route.audit ?? "",
        status: context.res.statusCode,
        requestId,
        ...actor,
      },
    });
  });
}
