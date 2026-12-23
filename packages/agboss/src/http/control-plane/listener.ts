import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AnyTenantApp } from "../../app/types.js";
import { kilobytes } from "../../units/index.js";
import { Clock } from "../../infrastructure/clock.js";
import { frameworkLogOf, Logger, type FrameworkLog } from "../../infrastructure/logger.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import type { Class } from "../../components/injection.js";
import {
  ADDRESS_CEILING_FACTOR,
  admitted,
  notifyHost,
  type Admission,
  type TryLimits,
} from "./admission.js";
import { answerFor } from "./failure.js";
import { controlPlaneAuthenticatorOf } from "./authenticator.decorator.js";
import type { ControlPlaneAuthenticatorHandler } from "./auth-result.js";
import type { ControlPlaneHttpOptions } from "./options.js";
import { StaticBearerControlPlaneAuthenticator } from "./bearer-auth.js";
import { OidcJwtControlPlaneAuthenticator } from "./oidc-jwt.js";
import { KnownCallers } from "./known-callers.js";
import { checkedRateLimit, TokenBuckets } from "./rate-limit.js";
import type { ControlPlaneRateLimit } from "./rate-limit.js";
import { sendData, sendError } from "./refusal.js";
import { matched, type Route } from "./route-types.js";
import { audited, pseudonymizer } from "./audit.js";
import { ERASE_ROUTES } from "./routes-erase.js";
import { EXECUTION_CHANGE_ROUTES } from "./routes-executions-change.js";
import { HOLD_ROUTES } from "./routes-holds.js";
import { PAUSE_ROUTES } from "./routes-pauses.js";
import { READ_ROUTES } from "./routes-read.js";
import { THREAD_ROUTES } from "./routes-threads.js";
import { requireCapability } from "./scope.js";

/**
 * `controlPlaneHttpListener(app, options)` (#1626, ADR-0047): the authenticated operator API on `node:http`, beside
 * `a2aHttpListener` and `mcpHttpListener` — mounted by the host on any server, serving nothing outside its `base`.
 * Every request under the base is authenticated first (an unknown path is `401` to a stranger: no route is told),
 * then routed, then its capability and tenant are checked, then it runs.
 */

const DEFAULT_BASE = "/control/v1";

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

/** The base path, normalised: a leading slash, none at the end. */
function baseOf(text: string | undefined): string {
  const base = (text ?? DEFAULT_BASE).replace(/\/+$/u, "");
  if (!base.startsWith("/") || base.includes("?") || base.includes("#"))
    throw new ConfigError.Option({
      message: "[control.base-invalid] base is a path that starts with a slash",
    });
  return base;
}

/** The path under the base, or `undefined` for a request the listener does not serve. */
function pathUnder(
  base: string,
  req: IncomingMessage,
): { path: string; query: URLSearchParams } | undefined {
  const url = new URL(req.url ?? "/", "http://control-plane.invalid");
  if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return undefined;
  return { path: url.pathname.slice(base.length), query: url.searchParams };
}

/** The decoded values of a path's segments; `undefined` when one is not valid UTF-8 percent-encoding. */
function decoded(params: Readonly<Record<string, string>>): Record<string, string> | undefined {
  try {
    return Object.fromEntries(
      Object.entries(params).map(([name, value]) => [name, decodeURIComponent(value)]),
    );
  } catch {
    return undefined;
  }
}

interface Serving {
  readonly app: AnyTenantApp;
  readonly admission: Admission;
  readonly routes: readonly Route[];
  readonly base: string;
  readonly log: FrameworkLog;
  readonly maxBody: number;
  readonly clock: Clock;
  /** What an erasure's audit entry names of the operator, in place of its id. */
  readonly pseudonymOf: (tenantId: string, actorId: string) => string;
}

async function serve(s: Serving, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const target = pathUnder(s.base, req);
  if (target === undefined) {
    sendError(res, 404, "control.not-found", "no such route");
    return;
  }
  const principal = await admitted(s.admission, req, res, `${req.method ?? "GET"} ${target.path}`);
  if (principal === undefined) return;
  const found = matched(s.routes, target.path);
  const params = found === undefined ? undefined : decoded(found.params);
  if (found === undefined || params === undefined) {
    sendError(res, 404, "control.not-found", "no such route");
    return;
  }
  const route = found.candidates.find((candidate) => candidate.method === req.method);
  if (route === undefined) {
    sendError(res, 405, "control.method-not-allowed", "this route does not take this method", {
      allow: found.candidates.map((candidate) => candidate.method).join(", "),
    });
    return;
  }
  const requestId = randomUUID();
  res.setHeader("x-request-id", requestId);
  const context = {
    app: s.app,
    principal,
    req,
    res,
    params,
    query: target.query,
    maxBody: s.maxBody,
    clock: s.clock,
  };
  if (route.audit !== undefined) audited(s.log, route, context, requestId, s.pseudonymOf);
  requireCapability(context, route.capability);
  const data = await route.handle(context);
  if (data !== undefined) sendData(res, data);
}

/** Whether the authenticator is the application's own: only the built-in ones are known to read `Authorization`. */
const isCustom = (authenticator: ControlPlaneHttpOptions["authenticator"]): boolean =>
  !(
    authenticator instanceof OidcJwtControlPlaneAuthenticator ||
    authenticator instanceof StaticBearerControlPlaneAuthenticator
  );

/** The buckets of a stranger's tries: the limit per credential, and ten times it per address. */
const triesOf = (limit: ControlPlaneRateLimit, clock: Clock): TryLimits => ({
  credential: new TokenBuckets(limit, clock),
  known: new TokenBuckets(
    {
      burst: limit.burst * ADDRESS_CEILING_FACTOR,
      perSecond: limit.perSecond * ADDRESS_CEILING_FACTOR,
    },
    clock,
  ),
  address: new TokenBuckets(
    {
      burst: limit.burst * ADDRESS_CEILING_FACTOR,
      perSecond: limit.perSecond * ADDRESS_CEILING_FACTOR,
    },
    clock,
  ),
});

/** The listener: `(req, res) => void` for `http.createServer`; a failure is answered, never thrown. */
export function controlPlaneHttpListener(
  app: AnyTenantApp,
  options: ControlPlaneHttpOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  const clock = app.resolve(Clock);
  const limited = options.rateLimit === undefined ? undefined : checkedRateLimit(options.rateLimit);
  const serving: Serving = {
    app,
    base: baseOf(options.base),
    routes: [
      ...READ_ROUTES,
      ...PAUSE_ROUTES,
      ...THREAD_ROUTES,
      ...HOLD_ROUTES,
      ...EXECUTION_CHANGE_ROUTES,
      ...ERASE_ROUTES,
    ],
    maxBody: options.maxBodySize ?? kilobytes(256),
    clock,
    pseudonymOf: pseudonymizer(options),
    log: frameworkLogOf(app.resolve(Logger), clock),
    admission: {
      authenticator: authenticatorOf(app, options.authenticator),
      buckets: limited === undefined ? undefined : new TokenBuckets(limited, clock),
      tries: limited === undefined ? undefined : triesOf(limited, clock),
      known: limited === undefined ? undefined : new KnownCallers(clock),
      clientAddress: options.clientAddress ?? ((req) => req.socket.remoteAddress ?? ""),
      credentialKey: options.credentialKey ?? ((req) => req.headers.authorization),
      onError: options.onError,
    },
  };
  if (limited !== undefined && options.clientAddress === undefined)
    serving.log.warn(
      "control.rate-limit-shared-address",
      "the control plane's rateLimit counts tries by the socket's address: behind a proxy every caller shares it — name clientAddress",
    );
  if (
    limited !== undefined &&
    options.credentialKey === undefined &&
    isCustom(options.authenticator)
  )
    serving.log.warn(
      "control.rate-limit-credential-key",
      "the control plane's rateLimit reads the Authorization header as the credential: an authenticator of your own that reads another field must name it in credentialKey",
    );
  return (req, res) => {
    serve(serving, req, res).catch((error: unknown) => {
      const refusal = answerFor(error);
      if (refusal.status === 500) {
        notifyHost(options.onError, error, req);
        serving.log.error("control.failed", "a control-plane request failed");
      }
      if (!res.headersSent) sendError(res, refusal.status, refusal.code, refusal.message);
      else res.destroy();
    });
  };
}
