import { ConfigError } from "../../core/error-families/config-errors.js";
import type { EnvRef } from "../../environments/env-ref.js";
import { Clock, systemClock } from "../../infrastructure/clock.js";
import { hours, minutes, seconds, type Milliseconds } from "../../units/index.js";
import type { HttpAuthRequest } from "../http-auth.js";
import {
  type ControlPlaneAuthenticatorHandler,
  type ControlPlaneAuthResult,
} from "./auth-result.js";
import { bearerTokenOf, invalidToken, missingToken } from "./bearer-header.js";
import { textOf } from "./config-value.js";
import { JWKS_DEFAULTS, JwksCache, jwksUriOf } from "./jwks-cache.js";
import { isKeyFor, isSignedBy, parseJwt } from "./jws.js";
import { principalOf, type ClaimsPolicy } from "./oidc-claims.js";
import type { ControlPlaneGrant, ControlPlaneRole } from "./types.js";

/**
 * `OidcJwtControlPlaneAuthenticator` (#1626, ADR-0047): `Authorization: Bearer <jwt>` verified against
 * the issuer's JWKS with `node:crypto` alone — an asymmetric algorithm only (RS256/384/512, PS256,
 * ES256/384, EdDSA; `none` and `HS*` are refused), `iss`, `aud`, a required `exp`, `nbf`, a clock
 * tolerance on the application's `Clock`. Every refusal says the same thing: nothing of the token
 * (its claims, its key id, why) reaches the caller or a log.
 */

/** `new OidcJwtControlPlaneAuthenticator({ … })`. */
export interface OidcJwtControlPlaneOptions {
  readonly issuer: string | EnvRef<string>;
  readonly audience: string | EnvRef<string>;
  readonly jwksUri: string | EnvRef<string>;
  /** The claim of the actor's id; default `"sub"`. */
  readonly actorIdClaim?: string;
  /** The claim of `PauseActor.orgId` (`"org_id"`); none by default. */
  readonly orgIdClaim?: string;
  /** The claim of the role, a string or a list; default `"roles"`. */
  readonly rolesClaim?: string;
  /**
   * The issuer's role names as control-plane roles. Required, unless `trustRawRoleNames` says the claim's own values
   * (`"admin"`, `"operator"`, …) are control-plane roles: in a shared identity provider a generic role name is often
   * granted for other reasons.
   */
  readonly roleMap?: Readonly<Record<string, ControlPlaneRole | readonly ControlPlaneRole[]>>;
  /**
   * The issuer's role names that grant a capability no role gives (`{ "agboss-pause-override": "override-assignee" }`), read from
   * the role claim beside the roles. Without it no token has one, whatever its claim names.
   */
  readonly grantMap?: Readonly<Record<string, ControlPlaneGrant>>;
  /** Read the role claim's values as control-plane role names, with no `roleMap`: an explicit opt-in. */
  readonly trustRawRoleNames?: boolean;
  /** The `typ` header the token must have (`"at+jwt"`, RFC 9068), compared without case; not checked when left out. */
  readonly tokenType?: string;
  /** The `azp` claim the token must have (the client it was issued to); not checked when left out. */
  readonly authorizedParty?: string;
  /** The claim of the tenants, `"*"` or a list; default `"tenants"`. */
  readonly tenantsClaim?: string;
  /** The tenants of a token whose claim names none; with neither, such a token is forbidden. */
  readonly defaultAllowedTenants?: "all" | readonly string[];
  /** How far a clock may differ from the issuer's; default `seconds(30)`, at most `minutes(5)`. */
  readonly clockTolerance?: Milliseconds;
  /** How long the keys are kept: `minutes(15)` by default, at least `seconds(10)` (the gap between two renewals), at most `hours(24)`. */
  readonly jwksCacheTtl?: Milliseconds;
  /** The framework's time (a test's `VirtualClock`); the system's by default. */
  readonly clock?: Clock;
  /** Where settings given as `EnvRef`s are read; the process's by default. */
  readonly env?: NodeJS.ProcessEnv;
  /** The transport of the JWKS request; global `fetch` by default. */
  readonly fetch?: typeof fetch;
}

/** The most a clock may differ from the issuer's: beyond it an expired token is a credential again. */
const MAX_CLOCK_TOLERANCE = minutes(5);
/** The longest the issuer's keys are kept: a revoked one is taken no longer. */
const MAX_JWKS_TTL = hours(24);

const refused = (why: string): ConfigError.Option =>
  new ConfigError.Option({ message: `[control.oidc-invalid] ${why}` });

/** The times that would take an expired token, or a revoked key, for ever: refused at the start (`NaN` too). */
function checkedTimes({
  jwksCacheTtl = minutes(15),
  clockTolerance = seconds(0),
}: OidcJwtControlPlaneOptions): void {
  if (!(jwksCacheTtl >= JWKS_DEFAULTS.refreshGap))
    throw refused("jwksCacheTtl is at least 10 seconds");
  if (jwksCacheTtl > MAX_JWKS_TTL)
    throw refused("jwksCacheTtl is at most 24 hours: a key the issuer revokes is taken that long");
  if (!(clockTolerance >= 0)) throw refused("clockTolerance is not negative");
  if (clockTolerance > MAX_CLOCK_TOLERANCE)
    throw refused("clockTolerance is at most 5 minutes: an expired token is taken that long");
}

/** The settings that make the authenticator unsafe or unusable: refused at the start. */
function checkedSettings(options: OidcJwtControlPlaneOptions): void {
  if (options.roleMap === undefined && options.trustRawRoleNames !== true)
    throw refused(
      "name a roleMap, or set trustRawRoleNames: true to read the role claim's values as roles",
    );
  if (options.roleMap !== undefined && options.trustRawRoleNames === true)
    throw refused("roleMap and trustRawRoleNames exclude each other");
  checkedTimes(options);
}

/** Whether a token's `typ` header is the one required, compared without case; anything passes when none is required. */
const isOfType = (typ: unknown, required: string | undefined): boolean =>
  required === undefined || (typeof typ === "string" && typ.toLowerCase() === required);

/** Verifies an OIDC access token as a control-plane principal. */
export class OidcJwtControlPlaneAuthenticator implements ControlPlaneAuthenticatorHandler {
  readonly #policy: ClaimsPolicy;
  readonly #keys: JwksCache;
  readonly #clock: Clock;
  readonly #tokenType: string | undefined;

  constructor(options: OidcJwtControlPlaneOptions) {
    const env = options.env ?? process.env;
    checkedSettings(options);
    this.#clock = options.clock ?? systemClock;
    this.#tokenType = options.tokenType?.toLowerCase();
    this.#policy = {
      issuer: textOf("issuer", options.issuer, env),
      audience: textOf("audience", options.audience, env),
      actorIdClaim: options.actorIdClaim ?? "sub",
      orgIdClaim: options.orgIdClaim,
      rolesClaim: options.rolesClaim ?? "roles",
      roleMap: options.roleMap,
      grantMap: options.grantMap,
      authorizedParty: options.authorizedParty,
      tenantsClaim: options.tenantsClaim ?? "tenants",
      defaultAllowedTenants: options.defaultAllowedTenants,
      toleranceSeconds: (options.clockTolerance ?? seconds(30)) / 1000,
    };
    this.#keys = new JwksCache({
      uri: jwksUriOf(textOf("jwksUri", options.jwksUri, env)),
      clock: this.#clock,
      ttl: options.jwksCacheTtl ?? minutes(15),
      refreshGap: JWKS_DEFAULTS.refreshGap,
      fetchTimeout: JWKS_DEFAULTS.fetchTimeout,
      fetch: options.fetch ?? globalThis.fetch,
    });
  }

  async authenticate(request: HttpAuthRequest): Promise<ControlPlaneAuthResult> {
    const bearer = bearerTokenOf(request.http);
    if (bearer === "none") return missingToken();
    const jwt = bearer === "invalid" ? undefined : parseJwt(bearer.token);
    if (jwt === undefined) return invalidToken();
    const { typ, kid } = jwt.header;
    if (!isOfType(typ, this.#tokenType)) return invalidToken();
    if (kid !== undefined && typeof kid !== "string") return invalidToken();
    const candidates = (await this.#keys.keysFor(kid)).filter((key) =>
      isKeyFor(key, jwt.algorithm),
    );
    // no `kid` names a key only when the issuer has one key that could have signed
    if (kid === undefined && candidates.length > 1) return invalidToken();
    if (!candidates.some((candidate) => isSignedBy(jwt, candidate))) return invalidToken();
    return principalOf(jwt.claims, this.#policy, this.#clock.now().getTime() / 1000);
  }
}
