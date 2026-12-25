import type { HttpAuthRequest } from "../http-auth.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { keyTextRuleOf } from "../../core/key-text-rule.js";
import { CONTROL_PLANE_ROLES, isControlPlaneGrant, reachesAllTenants } from "./rbac.js";
import type { ControlPlanePrincipal } from "./types.js";

/**
 * The protocol-agnostic result of authenticating a control-plane request (#1626), symmetric with
 * `HttpAuthResult` (#1316): built only by `ControlPlaneAuthResult.authenticated(…)` /
 * `.unauthenticated(…)` / `.forbidden(…)`; a plain object does not compile and is refused at run time.
 */

/** How an authenticator decided on a request. */
export enum ControlPlaneAuthKind {
  /** The caller is known: the request runs as its principal. */
  Authenticated = "authenticated",
  /** No or unknown credentials: `401`, with `WWW-Authenticate` when a challenge is given. */
  Unauthenticated = "unauthenticated",
  /** The caller is known but may not do this: `403`. */
  Forbidden = "forbidden",
}

declare const controlPlaneAuthResult: unique symbol;

/** The caller is known: the request runs as `principal`. */
export interface AuthenticatedControlPlaneResult {
  /** A mark only `ControlPlaneAuthResult.authenticated` / `.unauthenticated` / `.forbidden` give. */
  readonly [controlPlaneAuthResult]: true;
  readonly kind: ControlPlaneAuthKind.Authenticated;
  readonly principal: ControlPlanePrincipal;
}

/** The caller is refused: `reason` goes to it on the wire, `challenge` in `WWW-Authenticate`. */
export interface RejectedControlPlaneResult {
  /** A mark only `ControlPlaneAuthResult.authenticated` / `.unauthenticated` / `.forbidden` give. */
  readonly [controlPlaneAuthResult]: true;
  readonly kind: ControlPlaneAuthKind.Unauthenticated | ControlPlaneAuthKind.Forbidden;
  /** The host's reason, sent to the caller: never a secret, a token or a claim. */
  readonly reason: string;
  readonly challenge?: string;
}

/** An authenticator's answer. */
export type ControlPlaneAuthResult = AuthenticatedControlPlaneResult | RejectedControlPlaneResult;

/** What a control-plane authenticator declares: `authenticate(request)`, sync or async. */
export interface ControlPlaneAuthenticatorHandler {
  authenticate(request: HttpAuthRequest): ControlPlaneAuthResult | Promise<ControlPlaneAuthResult>;
}

const built = new WeakSet<object>();

const brand = <TResult extends object>(result: TResult): TResult => {
  const frozen = Object.freeze(result);
  built.add(frozen);
  return frozen;
};

const refused = (why: string): ConfigError.Option =>
  new ConfigError.Option({ message: `[control.principal-invalid] ${why}` });

/** At least one role; every role and grant is one the control plane knows. */
function assertKnownRights({ roles, grants = new Set() }: ControlPlanePrincipal): void {
  if (roles.size === 0) throw refused("the principal holds no role");
  for (const role of roles)
    if (!CONTROL_PLANE_ROLES.includes(role)) throw refused("the principal names an unknown role");
  if (![...grants].every(isControlPlaneGrant))
    throw refused("the principal names an unknown grant");
}

/** A principal that cannot be admitted: no role, no tenant, an actor that is no key. Fails closed. */
function assertAdmissible(principal: ControlPlanePrincipal): void {
  if (keyTextRuleOf(principal.actor.id) !== undefined)
    throw refused("the actor's id is not a valid key text");
  const { orgId } = principal.actor;
  if (orgId !== undefined && keyTextRuleOf(orgId) !== undefined)
    throw refused("the actor's orgId is not a valid key text");
  assertKnownRights(principal);
  const { allowedTenants } = principal;
  if (!reachesAllTenants(allowedTenants) && !(allowedTenants.size > 0))
    throw refused('allowedTenants is empty: name the tenants or "all"');
}

/** The only way to build an authenticator's answer. */
export const ControlPlaneAuthResult = {
  /** The caller is known; the principal is checked (a role, a tenant, an actor that is a key) and frozen. */
  authenticated(principal: ControlPlanePrincipal): AuthenticatedControlPlaneResult {
    assertAdmissible(principal);
    const kind = ControlPlaneAuthKind.Authenticated;
    const { allowedTenants, grants } = principal;
    const own: ControlPlanePrincipal = {
      ...principal,
      actor: Object.freeze({ ...principal.actor }),
      roles: new Set(principal.roles),
      ...(grants === undefined ? {} : { grants: new Set(grants) }),
      allowedTenants: allowedTenants === "all" ? allowedTenants : new Set(allowedTenants),
    };
    return brand({ kind, principal: Object.freeze(own) }) as AuthenticatedControlPlaneResult;
  },
  /** No or unknown credentials: `401`. `reason` is sent to the caller; `challenge` is the `WWW-Authenticate` header. */
  unauthenticated(
    reason: string,
    options: { readonly challenge?: string } = {},
  ): RejectedControlPlaneResult {
    const kind = ControlPlaneAuthKind.Unauthenticated;
    const challenge = options.challenge === undefined ? {} : { challenge: options.challenge };
    return brand({ kind, reason, ...challenge }) as RejectedControlPlaneResult;
  },
  /** Known credentials that may not do this: `403`. */
  forbidden(reason: string): RejectedControlPlaneResult {
    return brand({ kind: ControlPlaneAuthKind.Forbidden, reason }) as RejectedControlPlaneResult;
  },
} as const;

/** Whether a value is an answer the builders made (an authenticator in plain JS may return anything). */
export const isControlPlaneAuthResult = (value: unknown): value is ControlPlaneAuthResult =>
  built.has(Object(value) as object);
