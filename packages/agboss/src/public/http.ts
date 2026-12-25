// HTTP authentication (#1316): who calls a listener, the one decorator and result every listener takes.
export {
  HttpAuthenticator,
  type HttpAuthenticatorHandler,
  type HttpAuthenticatorMeta,
  type HttpAuthenticatorOptions,
} from "../http/http-authenticator.js";
export {
  HttpAuthKind,
  HttpAuthResult,
  type AuthenticatedHttpAuthResult,
  type HttpAuthRequest,
  type HttpCaller,
  type RejectedHttpAuthResult,
} from "../http/http-auth.js";
export {
  HttpSecurity,
  HttpSecuritySchemeKind,
  type HttpSecurityScheme,
} from "../http/http-security.js";

// An execution's stream as server-sent events (#1613).
export {
  writeExecutionSse,
  executionSseResponse,
  type ExecutionSseOptions,
} from "../http/execution-sse.js";

// The authenticated remote control plane's authentication and RBAC (#1626, ADR-0047).
export {
  ControlPlaneAuthKind,
  ControlPlaneAuthResult,
  type AuthenticatedControlPlaneResult,
  type ControlPlaneAuthenticatorHandler,
  type RejectedControlPlaneResult,
} from "../http/control-plane/auth-result.js";
export {
  StaticBearerControlPlaneAuthenticator,
  type StaticBearerOptions,
  type StaticBearerToken,
} from "../http/control-plane/bearer-auth.js";
export {
  OidcJwtControlPlaneAuthenticator,
  type OidcJwtControlPlaneOptions,
} from "../http/control-plane/oidc-jwt.js";
export {
  ControlPlaneAuthenticator,
  type ControlPlaneAuthenticatorMeta,
  type ControlPlaneAuthenticatorOptions,
} from "../http/control-plane/authenticator.decorator.js";
export { controlPlaneHttpListener } from "../http/control-plane/listener.js";
export type {
  ControlPlaneHttpOptions,
  ControlPlaneScoringLimits,
} from "../http/control-plane/options.js";
export type { ControlPlaneRateLimit } from "../http/control-plane/rate-limit.js";
export { effectiveCapabilitiesOf } from "../http/control-plane/rbac.js";
export type {
  ControlPlaneCapability,
  ControlPlaneGrant,
  ControlPlanePrincipal,
  ControlPlaneRole,
  ControlPlaneTenants,
} from "../http/control-plane/types.js";
