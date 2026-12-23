import { sign } from "node:crypto";
import { systemClock, type Clock } from "../../infrastructure/clock.js";
import { GeminiApiError } from "./gemini-api.js";
import type { ServiceAccount } from "./vertex-credentials.js";
import { isRecord } from "../calls/event-stream.js";

/**
 * The OAuth2 access token of a service account (#1518), with no SDK: an RS256 JWT assertion signed with
 * `node:crypto`, exchanged at the token endpoint through the provider's own `fetch` (its timeout, retry
 * policy and breaker; inside the model transport, so an eval that blocks tool HTTP still lets it through).
 * One token per source, refreshed single-flight on the runtime clock.
 */

export const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
export const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";
/** The lifetime of an assertion, the longest Google takes. */
const ASSERTION_SECONDS = 3600;
/** A token with less than this left is exchanged anew. */
const REFRESH_AHEAD_MS = 5 * 60 * 1000;

/** The longest description of a refusal that is kept. */
const MOST_SHOWN = 200;
/** The OAuth2 errors that say the key, not the request, was refused. */
const KEY_REFUSALS: ReadonlySet<string> = new Set(["invalid_grant", "invalid_client"]);

const base64Url = (value: Buffer | string): string => Buffer.from(value).toString("base64url");

/** The signed assertion for `audience`, issued at `issuedAt` (epoch seconds). */
export function signedAssertion(
  account: ServiceAccount,
  audience: string,
  issuedAt: number,
  scope: string = CLOUD_PLATFORM_SCOPE,
): string {
  // a key with no id has no `kid`: `JSON.stringify` leaves out what is `undefined`
  const header = { alg: "RS256", typ: "JWT", kid: account.keyId };
  const claims = {
    iss: account.clientEmail,
    scope,
    aud: audience,
    iat: issuedAt,
    exp: issuedAt + ASSERTION_SECONDS,
  };
  const input = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  return `${input}.${base64Url(sign("RSA-SHA256", Buffer.from(input), account.privateKey))}`;
}

/** What a token source is made with: the exchange endpoint, the fetch it goes through, the clock. */
export interface TokenSourceOptions {
  readonly tokenUrl: string;
  readonly fetch: typeof fetch;
  readonly clock?: Clock | undefined;
  /** The scopes the token is for (#1618), space-separated on the wire; default `cloud-platform`. */
  readonly scopes?: readonly string[] | undefined;
  /** Told when the endpoint refuses what the key signed (`invalid_grant`: disabled, deleted), not when it fails otherwise. */
  readonly keyRefused?: (() => void) | undefined;
}

interface Token {
  readonly value: string;
  /** When it expires, on the clock's monotonic time. */
  readonly expiresAt: number;
}

export class VertexTokenSource {
  readonly #account: ServiceAccount;
  readonly #options: TokenSourceOptions;
  readonly #clock: Clock;
  #token: Token | undefined;
  #refreshing: Promise<Token> | undefined;

  constructor(account: ServiceAccount, options: TokenSourceOptions) {
    this.#account = account;
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
  }

  /** A token with more than five minutes left: the cached one, else one exchange all callers wait for. */
  async token(): Promise<string> {
    const held = this.#token;
    if (held !== undefined && this.#remaining(held) > REFRESH_AHEAD_MS) return held.value;
    try {
      return (await this.#refresh()).value;
    } catch (error) {
      // an exchange that fails while the token in hand is still good does not drop the call
      if (held !== undefined && this.#remaining(held) > 0) return held.value;
      throw error;
    }
  }

  /** The API refused `token` (revoked, expired early): it is not used again; one exchange follows the first caller to say so. */
  rejected(token: string): void {
    if (this.#token?.value === token) this.#token = undefined;
  }

  #remaining(token: Token): number {
    return token.expiresAt - this.#clock.monotonicNow();
  }

  #refresh(): Promise<Token> {
    this.#refreshing ??= this.#exchange().finally(() => {
      this.#refreshing = undefined;
    });
    return this.#refreshing;
  }

  async #exchange(): Promise<Token> {
    const audience = this.#options.tokenUrl;
    const issuedAt = Math.floor(this.#clock.now().getTime() / 1000);
    const scopes = this.#options.scopes;
    const scope = scopes === undefined || scopes.length === 0 ? undefined : scopes.join(" ");
    const assertion = signedAssertion(this.#account, audience, issuedAt, scope);
    const response = await this.#options.fetch(audience, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: GRANT_TYPE, assertion }).toString(),
    });
    if (!response.ok) throw await this.#refusalOf(response);
    const token = tokenOf(await response.json().catch(() => undefined), this.#clock);
    this.#token = token;
    return token;
  }

  /** A refused exchange: the OAuth2 `error` and its description, never the assertion that was sent. */
  async #refusalOf(response: Response): Promise<GeminiApiError> {
    const body: unknown = await response.json().catch(() => undefined);
    const code = isRecord(body) && typeof body.error === "string" ? body.error : "no error code";
    if (KEY_REFUSALS.has(code)) this.#options.keyRefused?.();
    const description = isRecord(body) ? body.error_description : undefined;
    const detail = typeof description === "string" ? `: ${description.slice(0, MOST_SHOWN)}` : "";
    return new GeminiApiError(response.status, `token exchange refused (${code}${detail})`);
  }
}

/** The token of an exchange's answer; one that is no token with a lifetime fails the call. */
function tokenOf(body: unknown, clock: Clock): Token {
  const value = isRecord(body) ? body.access_token : undefined;
  const lifetime = isRecord(body) ? body.expires_in : undefined;
  if (typeof value !== "string" || value === "")
    throw new GeminiApiError(502, "the token endpoint answered no access_token");
  // `Number.isFinite` is false for what is no number (a text, none), and for the infinite: a token that never expires
  if (!Number.isFinite(lifetime) || Number(lifetime) <= 0)
    throw new GeminiApiError(502, "the token endpoint answered no usable expires_in");
  return { value, expiresAt: clock.monotonicNow() + Number(lifetime) * 1000 };
}
