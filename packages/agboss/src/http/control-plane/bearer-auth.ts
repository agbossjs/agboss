import { createHash, timingSafeEqual } from "node:crypto";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { keyTextRuleOf } from "../../core/key-text-rule.js";
import type { PauseActor } from "../../channels/pause-contexts.js";
import type { SecretRef } from "../../environments/env-ref.js";
import type { HttpAuthRequest } from "../http-auth.js";
import { ControlPlaneAuthResult, type ControlPlaneAuthenticatorHandler } from "./auth-result.js";
import { bearerTokenOf, invalidToken, missingToken } from "./bearer-header.js";
import { secretTextOf } from "./config-value.js";
import type { ControlPlaneGrant, ControlPlaneRole, ControlPlaneTenants } from "./types.js";

/**
 * `StaticBearerControlPlaneAuthenticator` (#1626, ADR-0047): service tokens held in the environment,
 * each bound to one fixed principal. A request's token is hashed and compared with the digest of
 * every configured token — all of them, in constant time, whatever matches and wherever — so neither
 * the number of tokens nor the position of a hit shows in the answer's time.
 */

/** One service token and who it is. */
export interface StaticBearerToken {
  readonly token: SecretRef;
  readonly actor: PauseActor;
  readonly roles: readonly ControlPlaneRole[];
  /** The capabilities no role gives (`"override-assignee"`), each by name; none by default. */
  readonly grants?: readonly ControlPlaneGrant[];
  readonly allowedTenants: "all" | readonly string[];
}

/** `new StaticBearerControlPlaneAuthenticator({ tokens })`. */
export interface StaticBearerOptions {
  readonly tokens: readonly StaticBearerToken[];
  /** Where the tokens' variables are read; the process's by default. */
  readonly env?: NodeJS.ProcessEnv;
}

interface Entry {
  readonly digest: Buffer;
  readonly principal: ControlPlaneAuthResult;
}

const digestOf = (token: string): Buffer => createHash("sha256").update(token).digest();

/** The fewest bytes of a static token: a guessable service token is a credential anyone can try. */
export const MIN_TOKEN_BYTES = 32;

const strongToken = (index: number, token: string): string => {
  if (Buffer.byteLength(token) < MIN_TOKEN_BYTES)
    throw refused(
      `tokens[${String(index)}].token is shorter than ${String(MIN_TOKEN_BYTES)} bytes`,
    );
  return token;
};

const refused = (why: string): ConfigError.Option =>
  new ConfigError.Option({ message: `[control.bearer-invalid] ${why}` });

const tenantsOf = (tenants: "all" | readonly string[], index: number): ControlPlaneTenants => {
  if (tenants === "all") return tenants;
  if (tenants.length === 0 || !tenants.every((tenant) => keyTextRuleOf(tenant) === undefined))
    throw refused(`tokens[${String(index)}].allowedTenants must be "all" or a list of tenant ids`);
  return new Set(tenants);
};

/** Authenticates a request by a service token of the environment. */
export class StaticBearerControlPlaneAuthenticator implements ControlPlaneAuthenticatorHandler {
  readonly #entries: readonly Entry[];

  constructor(options: StaticBearerOptions) {
    const env = options.env ?? process.env;
    if (options.tokens.length === 0)
      throw refused("no token is configured: the control plane serves no anonymous caller");
    const entries = options.tokens.map((entry, index): Entry => ({
      digest: digestOf(
        strongToken(index, secretTextOf(`tokens[${String(index)}].token`, entry.token, env)),
      ),
      // the answer is made now: a principal that cannot be admitted fails the start, not a request
      principal: ControlPlaneAuthResult.authenticated({
        actor: entry.actor,
        roles: new Set(entry.roles),
        ...(entry.grants === undefined ? {} : { grants: new Set(entry.grants) }),
        allowedTenants: tenantsOf(entry.allowedTenants, index),
      }),
    }));
    const distinct = new Set(entries.map((entry) => entry.digest.toString("hex")));
    if (distinct.size !== entries.length) throw refused("two tokens have the same value");
    this.#entries = entries;
  }

  authenticate(request: HttpAuthRequest): ControlPlaneAuthResult {
    const bearer = bearerTokenOf(request.http);
    if (bearer === "none") return missingToken();
    if (bearer === "invalid") return invalidToken();
    const presented = digestOf(bearer.token);
    let matched: Entry | undefined;
    for (const entry of this.#entries)
      if (timingSafeEqual(presented, entry.digest)) matched = entry;
    return matched?.principal ?? invalidToken();
  }
}
