import type { PauseActor } from "../../channels/pause-contexts.js";

/**
 * The control plane's vocabulary (#1626, ADR-0047): who may do what on `/control/v1`. A role is what
 * an operator is given; a capability is what a route asks for — the lattice between them is
 * `effectiveCapabilitiesOf` (`rbac.ts`).
 */

/** What an operator's token is given: `admin` holds every capability a role gives, `eraser` only reads and erases. */
export type ControlPlaneRole = "viewer" | "operator" | "eraser" | "admin";

/** What a route asks for. */
export type ControlPlaneCapability =
  "read" | "pause:capability" | "operate" | "erase" | "admin" | ControlPlaneGrant;

/**
 * A capability that no role gives, `admin` neither: a principal holds it only when it is granted by name.
 * `override-assignee` lets a caller who may `operate` act on a pause that is assigned to somebody else (`anyAssignee`), also one of
 * another organisation than theirs: the one the pause names, or the one its channel serves.
 */
export type ControlPlaneGrant = "override-assignee";

/** The tenants a principal may act in: every tenant, or an explicit, non-empty set. */
export type ControlPlaneTenants = "all" | ReadonlySet<string>;

/** Who calls the control plane, as an authenticator verified it. */
export interface ControlPlanePrincipal {
  /** The verified operator identity (`keyTextRuleOf`-valid): every mutation is attributed to it, never to the request body. */
  readonly actor: PauseActor;
  readonly roles: ReadonlySet<ControlPlaneRole>;
  /** The capabilities given beside the roles, each by name; none by default. */
  readonly grants?: ReadonlySet<ControlPlaneGrant> | undefined;
  readonly allowedTenants: ControlPlaneTenants;
  /** What a per-key limit (`controlPlane.rateLimit`) is keyed by, in place of the actor's id. */
  readonly rateLimitKey?: string | undefined;
}
