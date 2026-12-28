import type { AnyTenantApp } from "../../app/types.js";
import type { Class } from "../../components/injection.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import type { Clock } from "../../infrastructure/clock.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { Admission } from "./admission.js";
import type { ControlPlaneAuthenticatorHandler } from "./auth-result.js";
import { controlPlaneAuthenticatorOf } from "./authenticator.decorator.js";
import { StaticBearerControlPlaneAuthenticator } from "./bearer-auth.js";
import { KnownCallers } from "./known-callers.js";
import { OidcJwtControlPlaneAuthenticator } from "./oidc-jwt.js";
import type { ControlPlaneHttpOptions } from "./options.js";
import { checkedRateLimit, TokenBuckets, type ControlPlaneRateLimit } from "./rate-limit.js";
import { ADDRESS_CEILING_FACTOR, type TryLimits } from "./tries.js";

/** What admits the requests of a listener (#1626), made and checked once at its start. */

/** The authenticator of the listener: the instance, or the class's own from the application's container. */
function authenticatorOf(
  app: AnyTenantApp,
  given: ControlPlaneHttpOptions["authenticator"],
): ControlPlaneAuthenticatorHandler {
  const candidate: unknown = given;
  if (candidate === undefined || candidate === null)
    throw new ConfigError.Option({
      message:
        "[control.authenticator-required] the control plane has no authenticator: name a @ControlPlaneAuthenticator or a built-in one — it serves no anonymous caller",
    });
  if (typeof candidate !== "function") return given as ControlPlaneAuthenticatorHandler;
  if (controlPlaneAuthenticatorOf(candidate as Class) === undefined)
    throw new ConfigError.Component({
      message: `[control.not-an-authenticator] ${(candidate as Class).name} is not a @ControlPlaneAuthenticator — decorate it with @ControlPlaneAuthenticator() and list it in @Application({ services })`,
    });
  return app.resolve(candidate as Class<ControlPlaneAuthenticatorHandler>);
}

/** Whether the authenticator is the application's own: only the built-in ones are known to read `Authorization`. */
const isCustom = (authenticator: ControlPlaneHttpOptions["authenticator"]): boolean =>
  !(
    authenticator instanceof OidcJwtControlPlaneAuthenticator ||
    authenticator instanceof StaticBearerControlPlaneAuthenticator
  );

/** Ten times a limit: the address's, and a known pair's. */
const ceilingOf = (limit: ControlPlaneRateLimit): ControlPlaneRateLimit => ({
  burst: limit.burst * ADDRESS_CEILING_FACTOR,
  perSecond: limit.perSecond * ADDRESS_CEILING_FACTOR,
});

/** The buckets of a stranger's tries: the limit per credential, and ten times it per address. */
const triesOf = (limit: ControlPlaneRateLimit, clock: Clock): TryLimits => ({
  credential: new TokenBuckets(limit, clock),
  known: new TokenBuckets(ceilingOf(limit), clock),
  address: new TokenBuckets(ceilingOf(limit), clock),
});

/** What a rate limit reads of a request when the host does not say: told at the start, because each default can be wrong. */
function warnOfDefaults(log: FrameworkLog, options: ControlPlaneHttpOptions): void {
  if (options.clientAddress === undefined)
    log.warn(
      "control.rate-limit-shared-address",
      "the control plane's rateLimit counts tries by the socket's address: behind a proxy every caller shares it — name clientAddress",
    );
  if (options.credentialKey === undefined && isCustom(options.authenticator))
    log.warn(
      "control.rate-limit-credential-key",
      "the control plane's rateLimit reads the Authorization header as the credential: an authenticator of your own that reads another field must name it in credentialKey",
    );
}

/** The limits of `rateLimit`; without it nothing is limited. */
function limitsOf(
  options: ControlPlaneHttpOptions,
  clock: Clock,
  log: FrameworkLog,
): Pick<Admission, "buckets" | "tries" | "known"> {
  if (options.rateLimit === undefined)
    // Stryker disable next-line ObjectLiteral: callers only read .buckets, .tries, and .known, all undefined either way
    return { buckets: undefined, tries: undefined, known: undefined };
  const limit = checkedRateLimit(options.rateLimit);
  warnOfDefaults(log, options);
  return {
    buckets: new TokenBuckets(limit, clock),
    tries: triesOf(limit, clock),
    known: new KnownCallers(clock),
  };
}

/** What admits the requests of a listener with `options`. */
export function admissionOf(
  app: AnyTenantApp,
  options: ControlPlaneHttpOptions,
  clock: Clock,
  log: FrameworkLog,
): Admission {
  return {
    authenticator: authenticatorOf(app, options.authenticator),
    ...limitsOf(options, clock, log),
    clientAddress: options.clientAddress ?? ((req) => req.socket.remoteAddress ?? ""),
    credentialKey: options.credentialKey ?? ((req) => req.headers.authorization),
    onError: options.onError,
  };
}
