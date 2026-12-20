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
  VertexTokenSource,
} from "../models/gemini/vertex-jwt-auth.js";
import { RefreshingCache, type Fresh } from "./refreshing-cache.js";

/**
 * A Google OAuth2 access token with no SDK (#1618), the one source of `GcpAuth`: a service-account key
 * (the RS256 assertion of `vertex-jwt-auth.ts`, for the scopes asked) or the identity the metadata server
 * gives GKE and Compute Engine workloads (`GcpAuth.workloadIdentity()`). One exchange at a time, renewed
 * five minutes before the end, kept while it holds if a renewal fails.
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
}

const METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts";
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

/** How a source gets and drops its token. */
interface TokenSide {
  token(): Promise<string>;
  rejected(token: string): void;
}

export class GcpTokenSource {
  readonly #side: TokenSide;

  constructor(options: GcpTokenSourceOptions) {
    const { auth, fetch, clock } = options;
    const timed = clock ?? systemClock;
    if (auth.kind === "service-account") {
      // a malformed key fails where the source is made, naming the field and never the key
      const account = serviceAccountOf(auth.credentials);
      const source = new VertexTokenSource(account, {
        tokenUrl: tokenUrlOf(auth.tokenUrl, account.tokenUri),
        fetch: credentialFetchOf(
          fetch,
          timed,
          auth.exchangeTimeout ?? DEFAULT_EXCHANGE_TIMEOUT,
          "Google's token endpoint",
        ),
        clock,
        scopes: auth.scopes,
      });
      this.#side = {
        token: () => source.token(),
        rejected: (token) => {
          source.rejected(token);
        },
      };
    } else {
      const metadataFetch = credentialFetchOf(
        fetch,
        timed,
        auth.metadataTimeout ?? DEFAULT_METADATA_TIMEOUT,
        "Google's metadata server",
      );
      const cache = new RefreshingCache(() => metadataToken(auth, metadataFetch), timed);
      this.#side = {
        token: () => cache.get(),
        rejected: (token) => {
          cache.rejected((held) => held === token);
        },
      };
    }
  }

  /** A bearer token with more than five minutes left. */
  token(): Promise<string> {
    return this.#side.token();
  }

  /** The API refused `token`: it is not used again. */
  rejected(token: string): void {
    this.#side.rejected(token);
  }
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
  return metadataFresh(body);
}

/** The token and lifetime a metadata answer holds; one with neither usable is refused. */
function metadataFresh(body: unknown): Fresh<string> {
  const token = isRecord(body) ? body.access_token : undefined;
  const seconds = Number(isRecord(body) ? body.expires_in : undefined);
  if (typeof token !== "string" || token === "" || !Number.isFinite(seconds) || seconds <= 0)
    throw refused("the metadata server answered no usable token");
  return {
    value: headerValueOf(token, "the metadata server's access_token"),
    lifetimeMs: seconds * 1000,
  };
}
