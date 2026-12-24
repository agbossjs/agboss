import type { PauseActor } from "../../channels/pause-contexts.js";

/**
 * The control plane's vocabulary (#1626, ADR-0047): who may do what on `/control/v1`. A role is what
 * an operator is given; a capability is what a route asks for — the lattice between them is
 * `effectiveCapabilitiesOf` (`rbac.ts`).
 */

/** What an operator's token is given: `admin` holds every capability, `eraser` only reads and erases. */
export type ControlPlaneRole = "viewer" | "operator" | "eraser" | "admin";

/** What a route asks for. */
export type ControlPlaneCapability = "read" | "pause:capability" | "operate" | "erase" | "admin";

/** The tenants a principal may act in: every tenant, or an explicit, non-empty set. */
export type ControlPlaneTenants = "all" | ReadonlySet<string>;

/** Who calls the control plane, as an authenticator verified it. */
export interface ControlPlanePrincipal {
  /** The verified operator identity (`keyTextRuleOf`-valid): every mutation is attributed to it, never to the request body. */
  readonly actor: PauseActor;
  readonly roles: ReadonlySet<ControlPlaneRole>;
  readonly allowedTenants: ControlPlaneTenants;
  /** What a per-key limit (`controlPlane.rateLimit`) is keyed by, in place of the actor's id. */
  readonly rateLimitKey?: string | undefined;
}
