import { keyTextRuleOf } from "../../core/key-text-rule.js";
import { ApplicationContext } from "../../flow/context/application-context.js";
import { keepsNoRecords } from "../../infrastructure/execution-history-export.js";
import { reachesAllTenants, reachesTenant, holdsCapability } from "./rbac.js";
import { ControlPlaneRefusal } from "./refusal.js";
import type { RouteContext } from "./route-types.js";
import type { ControlPlaneCapability } from "./types.js";

/** The tenant a request names when it names none: the one an application with no `tenantContext` has. */
const DEFAULT_TENANT = "default";

const refuse = (status: number, code: string, message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(status, code, message);

/** The tenant of a read (`?tenantId=`, else `"default"`), which the caller's tenants must reach: else `403`. */
export function tenantOf(context: RouteContext): string {
  const tenantId = context.query.get("tenantId") ?? DEFAULT_TENANT;
  // a tenant id is a key's text: what is none never reaches a log line or a store
  if (keyTextRuleOf(tenantId) !== undefined)
    throw refuse(400, "control.query-invalid", "tenantId is not a valid tenant id");
  if (!reachesTenant(context.principal.allowedTenants, tenantId))
    throw refuse(403, "control.tenant-forbidden", "the caller may not act in this tenant");
  return tenantId;
}

/**
 * The tenant a change's body names, which the caller must reach. None named is none passed on — an application of many tenants
 * refuses the call (`validation.tenant-required`), one without tenants has `"default"`, which the caller must reach too.
 */
export function namedTenantOf(
  context: RouteContext,
  named: string | undefined,
): { readonly tenantId?: string } {
  if (named !== undefined && keyTextRuleOf(named) !== undefined)
    throw refuse(400, "control.body-invalid", "tenantId is not a valid tenant id");
  if (!reachesTenant(context.principal.allowedTenants, named ?? DEFAULT_TENANT))
    throw refuse(403, "control.tenant-forbidden", "the caller may not act in this tenant");
  return named === undefined ? {} : { tenantId: named };
}

/** One tenant's scope, or every tenant's (`?allTenants=true`, only for a caller that reaches them all). */
export function scopeOf(
  context: RouteContext,
): { readonly tenantId: string } | { readonly allTenants: true } {
  const all = context.query.get("allTenants");
  if (all === null || all === "false") return { tenantId: tenantOf(context) };
  if (all !== "true") throw refuse(400, "control.query-invalid", "allTenants is true or false");
  if (context.query.has("tenantId"))
    throw refuse(400, "control.query-invalid", "tenantId and allTenants exclude each other");
  if (!reachesAllTenants(context.principal.allowedTenants))
    throw refuse(403, "control.tenant-forbidden", "the caller may not act in every tenant");
  return { allTenants: true };
}

/** Throws `403 control.capability-forbidden` unless the caller holds `capability`. */
export function requireCapability(context: RouteContext, capability: ControlPlaneCapability): void {
  if (!holdsCapability(context.principal, capability))
    throw refuse(403, "control.capability-forbidden", "the caller's role lacks this capability");
}

/** Throws `403` unless the caller reaches every tenant (a cluster-wide read). */
export function requireAllTenants(context: RouteContext): void {
  if (!reachesAllTenants(context.principal.allowedTenants))
    throw refuse(403, "control.tenant-forbidden", "the caller may not act in every tenant");
}

/** The application keeps execution records, else `409`: no record at all would read as "nothing ran". */
export function requireKeptRecords(context: RouteContext): void {
  if (keepsNoRecords(context.app.resolve(ApplicationContext)))
    throw refuse(
      409,
      "records.not-kept",
      "the application keeps no execution records (retention.executionRecords)",
    );
}
