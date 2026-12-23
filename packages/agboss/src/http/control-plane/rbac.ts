import type {
  ControlPlaneCapability,
  ControlPlanePrincipal,
  ControlPlaneRole,
  ControlPlaneTenants,
} from "./types.js";

/** What each role is given (ADR-0047): `eraser` reads and erases, it never operates; `admin` holds all. */
const CAPABILITIES_OF_ROLE: Readonly<Record<ControlPlaneRole, readonly ControlPlaneCapability[]>> =
  {
    viewer: ["read"],
    operator: ["read", "pause:capability", "operate"],
    eraser: ["read", "erase"],
    admin: ["read", "pause:capability", "operate", "erase", "admin"],
  };

/** The roles a token may name: anything else is no role. */
export const CONTROL_PLANE_ROLES: readonly ControlPlaneRole[] = Object.keys(
  CAPABILITIES_OF_ROLE,
) as ControlPlaneRole[];

/** Whether `value` is one of the four roles. */
export const isControlPlaneRole = (value: unknown): value is ControlPlaneRole =>
  typeof value === "string" && Object.hasOwn(CAPABILITIES_OF_ROLE, value);

/** The capabilities a set of roles holds together: the union of each role's. */
export function effectiveCapabilitiesOf(
  roles: ReadonlySet<ControlPlaneRole>,
): ReadonlySet<ControlPlaneCapability> {
  const held = new Set<ControlPlaneCapability>();
  for (const role of roles)
    for (const capability of CAPABILITIES_OF_ROLE[role]) held.add(capability);
  return held;
}

/** Whether `principal` holds `capability`. */
export const holdsCapability = (
  principal: ControlPlanePrincipal,
  capability: ControlPlaneCapability,
): boolean => effectiveCapabilitiesOf(principal.roles).has(capability);

/** Whether `tenants` reaches `tenantId`: every tenant, or a member of the set. */
export const reachesTenant = (tenants: ControlPlaneTenants, tenantId: string): boolean =>
  tenants === "all" || tenants.has(tenantId);

/** Whether `tenants` reaches every tenant (a cluster-wide read, `allTenants`). */
export const reachesAllTenants = (tenants: ControlPlaneTenants): tenants is "all" =>
  tenants === "all";
