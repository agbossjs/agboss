import type { IncomingMessage } from "node:http";
import type { SecretRef } from "../../environments/env-ref.js";
import type { Class } from "../../components/injection.js";
import type { Bytes, Usd } from "../../units/index.js";
import type { ControlPlaneAuthenticatorHandler } from "./auth-result.js";
import type { ControlPlaneRateLimit } from "./rate-limit.js";

/** What `POST /reflections/score-sample` may spend on judges, whoever asks (#1664). */
export interface ControlPlaneScoringLimits {
  /** The limit of a request that names no `maxSpendUsd`; without it such a request is refused. */
  readonly defaultSpendUsd?: Usd | undefined;
  /** The most a request gets: a larger `maxSpendUsd` is lowered to it. */
  readonly spendCeilingUsd?: Usd | undefined;
}

/** `controlPlaneHttpListener(app, options)` (#1626, ADR-0047). */
export interface ControlPlaneHttpOptions {
  /**
   * Who calls: a `@ControlPlaneAuthenticator` class listed in `@Application({ services })`, or a built-in
   * authenticator instance. Required: there is no anonymous control plane.
   */
  readonly authenticator:
    Class<ControlPlaneAuthenticatorHandler> | ControlPlaneAuthenticatorHandler;
  /** The path it serves; default `"/control/v1"`. */
  readonly base?: string | undefined;
  /** The largest JSON request body read: over it `413`, nothing run. By default `kilobytes(256)`. */
  readonly maxBodySize?: Bytes | undefined;
  /** What one `POST /reflections/score-sample` may spend; by default what its `maxSpendUsd` says, and it must say it. */
  readonly reflectionScoring?: ControlPlaneScoringLimits | undefined;
  /** A per-caller token bucket; none by default. Over it `429` with `Retry-After`. */
  readonly rateLimit?: ControlPlaneRateLimit | undefined;
  /**
   * The address a refused credential is counted against (with `rateLimit`): the socket's by default. Behind a proxy
   * every caller has the proxy's, so without this the per-address ceiling is shared by everyone behind it: name the address your trusted
   * proxy sets (its `X-Forwarded-For`, parsed as you trust it).
   */
  readonly clientAddress?: ((req: IncomingMessage) => string) | undefined;
  /**
   * The key an erasure's audit entry names the operator by, and an override the assignees it passed over: a pseudonym of
   * `(tenant, actor id)`, never the id — what a request may ask the system to forget. A `secret("…")` read at the start; without one a key made at the start is
   * used, so entries correlate within one process only (a start warning says so). At least 32 bytes.
   */
  readonly auditKey?: SecretRef | undefined;
  /** Where `auditKey` is read; the process's by default. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /**
   * What a request offers as its credential, as the authenticator reads it (with `rateLimit`): its `Authorization` header unless
   * you say otherwise — an authenticator that reads a cookie or another header must name it here. A request that offers
   * none is counted by its address only. The credential is held as a hash.
   */
  readonly credentialKey?: ((req: IncomingMessage) => string | undefined) | undefined;
  /** Told of an error the listener or the authenticator hit, with the request: its text never goes on the wire. */
  readonly onError?: ((error: unknown, req: IncomingMessage) => void) | undefined;
}
