import { keyTextRuleOf } from "../../core/key-text-rule.js";
import { ControlPlaneAuthResult } from "./auth-result.js";
import { invalidToken } from "./bearer-header.js";
import { isControlPlaneGrant, isControlPlaneRole } from "./rbac.js";
import type {
  ControlPlaneGrant,
  ControlPlanePrincipal,
  ControlPlaneRole,
  ControlPlaneTenants,
} from "./types.js";

/** What a verified token's claims are read against (#1626): the issuer's, ours, and where the principal is in them. */
export interface ClaimsPolicy {
  readonly issuer: string;
  readonly audience: string;
  readonly actorIdClaim: string;
  readonly orgIdClaim: string | undefined;
  readonly rolesClaim: string;
  /** The `azp` claim the token must have; any when `undefined`. */
  readonly authorizedParty: string | undefined;
  readonly roleMap:
    Readonly<Record<string, ControlPlaneRole | readonly ControlPlaneRole[]>> | undefined;
  /** The issuer's role names that grant a capability no role gives. */
  readonly grantMap: Readonly<Record<string, ControlPlaneGrant>> | undefined;
  readonly tenantsClaim: string;
  readonly defaultAllowedTenants: "all" | readonly string[] | undefined;
  /** Seconds a clock may differ by. */
  readonly toleranceSeconds: number;
}

type Claims = Readonly<Record<string, unknown>>;

/** A claim read as a list: its items, or the one value it is; each item is held to what it must be where it is read. */
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [value]);

/** Whether the token is within its life (`exp` required, `nbf` when named) and is ours (`iss`, `aud`). */
function isAdmitted(claims: Claims, policy: ClaimsPolicy, now: number): boolean {
  const { exp, nbf, iss, aud } = claims;
  if (!Number.isFinite(exp) || (exp as number) + policy.toleranceSeconds <= now) return false;
  if (nbf !== undefined && (typeof nbf !== "number" || nbf - policy.toleranceSeconds > now))
    return false;
  if (policy.authorizedParty !== undefined && claims.azp !== policy.authorizedParty) return false;
  return iss === policy.issuer && listOf(aud).includes(policy.audience);
}

const keyText = (value: unknown): value is string =>
  typeof value === "string" && keyTextRuleOf(value) === undefined;

const rolesOf = (claims: Claims, policy: ClaimsPolicy): ReadonlySet<ControlPlaneRole> => {
  const roles = new Set<ControlPlaneRole>();
  for (const named of listOf(claims[policy.rolesClaim])) {
    if (typeof named !== "string") continue;
    const mapped =
      policy.roleMap === undefined
        ? named
        : Object.hasOwn(policy.roleMap, named)
          ? policy.roleMap[named]
          : undefined;
    for (const role of listOf(mapped)) if (isControlPlaneRole(role)) roles.add(role);
  }
  return roles;
};

/** What the role claim grants beside the roles: by the `grantMap` alone, never by a capability's own name. */
function grantsOf(claims: Claims, { grantMap = {}, rolesClaim }: ClaimsPolicy) {
  const named = listOf(claims[rolesClaim]).filter(
    (one): one is string => typeof one === "string" && Object.hasOwn(grantMap, one),
  );
  const grants = new Set(named.map((one) => grantMap[one]).filter(isControlPlaneGrant));
  return grants.size === 0 ? {} : { grants };
}

/** The tenants of the claim, else the default; `undefined` when a name is no key, or none is named. */
function tenantsOf(claims: Claims, policy: ClaimsPolicy): ControlPlaneTenants | undefined {
  const named = claims[policy.tenantsClaim];
  const given = named === undefined ? policy.defaultAllowedTenants : listOf(named);
  if (given === "all") return "all";
  if (given === undefined || given.length === 0) return undefined;
  if (given.includes("*")) return given.length === 1 ? "all" : undefined;
  return given.every(keyText) ? new Set<string>(given) : undefined;
}

/** The principal a verified token's claims make, or the refusal: an invalid token, or a caller known and given no role or tenant. */
export function principalOf(
  claims: Claims,
  policy: ClaimsPolicy,
  now: number,
): ControlPlaneAuthResult {
  if (!isAdmitted(claims, policy, now)) return invalidToken();
  const id = claims[policy.actorIdClaim];
  const orgId = policy.orgIdClaim === undefined ? undefined : claims[policy.orgIdClaim];
  if (!keyText(id) || (orgId !== undefined && !keyText(orgId))) return invalidToken();
  const roles = rolesOf(claims, policy);
  if (roles.size === 0)
    return ControlPlaneAuthResult.forbidden("the token grants no control-plane role");
  const allowedTenants = tenantsOf(claims, policy);
  if (allowedTenants === undefined)
    return ControlPlaneAuthResult.forbidden("the token grants no tenant");
  const actor = orgId === undefined ? { id } : { id, orgId };
  const principal: ControlPlanePrincipal = {
    actor,
    roles,
    ...grantsOf(claims, policy),
    allowedTenants,
  };
  return ControlPlaneAuthResult.authenticated(principal);
}
