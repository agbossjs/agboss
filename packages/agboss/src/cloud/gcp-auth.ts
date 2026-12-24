import { ConfigError } from "../core/error-families/config-errors.js";
import { systemClock, type Clock } from "../infrastructure/clock.js";
import type { Milliseconds } from "../units/index.js";
import {
  credentialFetchOf,
  DEFAULT_EXCHANGE_TIMEOUT,
  DEFAULT_METADATA_TIMEOUT,
  headerValueOf,
  type CredentialFetch,
} from "./credential-fetch.js";
import { isRecord } from "../models/calls/event-stream.js";
import { serviceAccountOf } from "../models/gemini/vertex-credentials.js";
import {
  CLOUD_PLATFORM_SCOPE,
  DEFAULT_TOKEN_URL,
  signedAssertion,
} from "../models/gemini/vertex-jwt-auth.js";
import { firstLineOf } from "./first-line.js";
import { RefreshingCache, type Fresh } from "./refreshing-cache.js";

/**
 * A Google OAuth2 access token with no SDK (#1618), the one source of `GcpAuth`: a service-account key
 * (the RS256 assertion of `vertex-jwt-auth.ts`, for the scopes asked) or the identity the metadata server
 * gives GKE and Compute Engine workloads (`GcpAuth.workloadIdentity()`). Both are renewed as AWS keys and Entra
 * tokens are (`RefreshingCache`): behind the token in hand, one exchange at a time, a failure backed off, and a
 * token a header cannot carry refused.
 */

/** `GcpAuth`, its secrets and settings read. */
export type ResolvedGcpAuth =
  | {
      readonly kind: "service-account";
      /** The key's JSON, read from its secret. */
      readonly credentials: string;
      readonly tokenUrl?: string | undefined;
      readonly scopes?: readonly string[] | undefined;
      /** How long Google's token endpoint may take (`GcpAuth.serviceAccount(…, { exchangeTimeout })`). */
      readonly exchangeTimeout?: Milliseconds | undefined;
    }
  | {
      readonly kind: "workload-identity";
      readonly serviceAccountEmail?: string | undefined;
      readonly scopes?: readonly string[] | undefined;
      /** How long the metadata server may take (`GcpAuth.workloadIdentity({ metadataTimeout })`). */
      readonly metadataTimeout?: Milliseconds | undefined;
    };

export interface GcpTokenSourceOptions {
  readonly auth: ResolvedGcpAuth;
  /** The connection's raw `fetch`: token requests have their own timeouts, never the model's retries or breaker. */
  readonly fetch: typeof fetch;
  readonly clock?: Clock | undefined;
  /** Told when the endpoint refuses what the service-account key signed (`invalid_grant`: disabled, deleted), not when it fails otherwise (#1619). */
  readonly keyRefused?: (() => void) | undefined;
}

const METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts";
const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const MOST_SHOWN = 200;
/** The OAuth2 errors that say the key, not the request, was refused. */
const KEY_REFUSALS: ReadonlySet<string> = new Set(["invalid_grant", "invalid_client"]);
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;

const refused = (what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `GCP credentials: ${what}` });

/** The token endpoint of a service account: the setting, else the key's, else Google's. Always https. */
function tokenUrlOf(given: string | undefined, fromKey: string | undefined): string {
  const url = given ?? fromKey ?? DEFAULT_TOKEN_URL;
  if (!URL.canParse(url) || new URL(url).protocol !== "https:")
    throw refused("the token endpoint must be an https URL");
  return url;
}

export class GcpTokenSource {
  readonly #cache: RefreshingCache<string>;

  constructor(options: GcpTokenSourceOptions) {
    const { auth, fetch } = options;
    const clock = options.clock ?? systemClock;
    this.#cache = new RefreshingCache(
      auth.kind === "service-account"
        ? accountExchangeOf(auth, { ...options, clock })
        : metadataExchangeOf(auth, fetch, clock),
      clock,
    );
  }

  /** A bearer token with more than five minutes left (renewed behind it when it nears its end). */
  token(): Promise<string> {
    return this.#cache.get();
  }

  /** How long the token in hand still holds; none when there is none. */
  remainingMs(): number | undefined {
    return this.#cache.remainingMs();
  }

  /** How long until the token held is worth renewing (`RefreshingCache.nextRenewalInMs`). */
  nextRenewalInMs(): number | undefined {
    return this.#cache.nextRenewalInMs();
  }

  /** The API refused `token`: it is not used again. */
  rejected(token: string): void {
    this.#cache.rejected((held) => held === token);
  }
}

/**
 * The exchange of a service-account key: its RS256 assertion for the scopes asked (`cloud-platform` when none)
 * at its token endpoint. A malformed key fails where the source is made, naming the field and never the key.
 */
function accountExchangeOf(
  auth: Extract<ResolvedGcpAuth, { kind: "service-account" }>,
  { fetch, clock, keyRefused }: GcpTokenSourceOptions & { readonly clock: Clock },
): () => Promise<Fresh<string>> {
  const account = serviceAccountOf(auth.credentials);
  const tokenUrl = tokenUrlOf(auth.tokenUrl, account.tokenUri);
  const scope = (auth.scopes ?? []).join(" ") || CLOUD_PLATFORM_SCOPE;
  const send = credentialFetchOf(
    fetch,
    clock,
    auth.exchangeTimeout ?? DEFAULT_EXCHANGE_TIMEOUT,
    "Google's token endpoint",
  );
  return async () => {
    const issuedAt = Math.floor(clock.now().getTime() / 1000);
    const response = await send(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: GRANT_TYPE,
        assertion: signedAssertion(account, tokenUrl, issuedAt, scope),
      }).toString(),
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      if (isRecord(body) && KEY_REFUSALS.has(String(body.error))) keyRefused?.();
      throw refusalOf(response.status, body);
    }
    return tokenFreshOf(body, "the token endpoint");
  };
}

/** A refused exchange: its OAuth2 error code and the first line of its description, never what was sent. */
function refusalOf(status: number, body: unknown): ConfigError.ModelProvider {
  const code = isRecord(body) && typeof body.error === "string" ? body.error : "no error code";
  const text = isRecord(body) ? body.error_description : undefined;
  const detail = typeof text === "string" ? `: ${firstLineOf(text, MOST_SHOWN)}` : "";
  return refused(`the token endpoint answered ${String(status)} (${code}${detail})`);
}

/** The exchange of the metadata server's identity. */
function metadataExchangeOf(
  auth: Extract<ResolvedGcpAuth, { kind: "workload-identity" }>,
  fetch: typeof globalThis.fetch,
  clock: Clock,
): () => Promise<Fresh<string>> {
  const send = credentialFetchOf(
    fetch,
    clock,
    auth.metadataTimeout ?? DEFAULT_METADATA_TIMEOUT,
    "Google's metadata server",
  );
  return () => metadataToken(auth, send);
}

/** A token of the metadata server for the workload's service account (`default` unless one is named). */
async function metadataToken(
  auth: Extract<ResolvedGcpAuth, { kind: "workload-identity" }>,
  fetch: CredentialFetch,
): Promise<Fresh<string>> {
  const email = auth.serviceAccountEmail ?? "default";
  if (!ACCOUNT.test(email)) throw refused("serviceAccountEmail is not an identifier");
  const scopes = auth.scopes ?? [CLOUD_PLATFORM_SCOPE];
  // the fixed metadata host; the account is one path segment (ACCOUNT)
  const url = new URL(`${METADATA}/${email}/token`);
  url.searchParams.set("scopes", scopes.join(","));
  const response = await fetch(url.href, { headers: { "metadata-flavor": "Google" } });
  if (!response.ok) throw refused(`the metadata server answered ${String(response.status)}`);
  const body: unknown = await response.json().catch(() => undefined);
  return tokenFreshOf(body, "the metadata server");
}

/** The token and lifetime an answer holds; one with neither usable is refused, naming `who` answered. */
function tokenFreshOf(body: unknown, who: string): Fresh<string> {
  const token = isRecord(body) ? body.access_token : undefined;
  const seconds = Number(isRecord(body) ? body.expires_in : undefined);
  if (typeof token !== "string" || token === "" || !Number.isFinite(seconds) || seconds <= 0)
    throw refused(`${who} answered no usable token`);
  return { value: headerValueOf(token, `${who}'s access_token`), lifetimeMs: seconds * 1000 };
}
