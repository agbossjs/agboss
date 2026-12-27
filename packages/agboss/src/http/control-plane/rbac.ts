import type {
  ControlPlaneCapability,
  ControlPlaneGrant,
  ControlPlanePrincipal,
  ControlPlaneRole,
  ControlPlaneTenants,
} from "./types.js";

/** What each role is given (ADR-0047): `eraser` reads and erases, it never operates; `admin` holds all but the grants. */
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

/** The capabilities no role gives: each is granted by name. */
export const CONTROL_PLANE_GRANTS: readonly ControlPlaneGrant[] = ["override-assignee"];

/** Whether `value` names a grant. */
export const isControlPlaneGrant = (value: unknown): value is ControlPlaneGrant =>
  // Stryker disable next-line MethodExpression: equivalent: CONTROL_PLANE_GRANTS has one element, so .some and .every agree on every value
  CONTROL_PLANE_GRANTS.some((grant) => grant === value);

/** The capabilities a set of roles holds together: the union of each role's. */
export function effectiveCapabilitiesOf(
  roles: ReadonlySet<ControlPlaneRole>,
): ReadonlySet<ControlPlaneCapability> {
  const held = new Set<ControlPlaneCapability>();
  for (const role of roles)
    for (const capability of CAPABILITIES_OF_ROLE[role]) held.add(capability);
  return held;
}

/** Whether `principal` holds `capability`: by a role, or granted by name. */
export const holdsCapability = (
  principal: ControlPlanePrincipal,
  capability: ControlPlaneCapability,
): boolean =>
  isControlPlaneGrant(capability)
    ? principal.grants?.has(capability) === true
    : effectiveCapabilitiesOf(principal.roles).has(capability);

/** Whether `tenants` reaches `tenantId`: every tenant, or a member of the set. */
export const reachesTenant = (tenants: ControlPlaneTenants, tenantId: string): boolean =>
  tenants === "all" || tenants.has(tenantId);

/** Whether `tenants` reaches every tenant (a cluster-wide read, `allTenants`). */
export const reachesAllTenants = (tenants: ControlPlaneTenants): tenants is "all" =>
  tenants === "all";
