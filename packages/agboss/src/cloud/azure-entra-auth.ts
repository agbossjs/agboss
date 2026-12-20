import { ConfigError } from "../core/error-families/config-errors.js";
import { systemClock, type Clock } from "../infrastructure/clock.js";
import type { Milliseconds } from "../units/index.js";
import { isRecord } from "../models/calls/event-stream.js";
import {
  credentialFetchOf,
  DEFAULT_EXCHANGE_TIMEOUT,
  DEFAULT_METADATA_TIMEOUT,
  headerValueOf,
  type CredentialFetch,
} from "./credential-fetch.js";
import { firstLineOf } from "./first-line.js";
import { readTokenFile } from "./token-file.js";
import { metadataUrlOf } from "./metadata-hosts.js";
import { RefreshingCache, type Fresh } from "./refreshing-cache.js";

/**
 * A Microsoft Entra ID bearer token with no `@azure/identity` (#1618), one of three ways, in this order:
 * a service principal's `clientSecret` (`client_credentials`); AKS Workload Identity
 * (`AZURE_FEDERATED_TOKEN_FILE`, the projected token as a client assertion); a managed identity (the
 * App Service / Container Apps `IDENTITY_ENDPOINT`, else the instance metadata service). One exchange at
 * a time for every caller, renewed five minutes before the end, kept while it holds if a renewal fails.
 */

/** The settings of `AzureAuth.entraId(...)`, read. */
export interface ResolvedEntra {
  readonly clientId?: string | undefined;
  readonly tenantId?: string | undefined;
  readonly clientSecret?: string | undefined;
  readonly scope?: string | undefined;
  readonly authorityHost?: string | undefined;
  /** How long a managed identity's endpoint may take (`AzureAuth.entraId({ metadataTimeout })`). */
  readonly metadataTimeout?: Milliseconds | undefined;
  /** How long Entra ID's token endpoint may take (`AzureAuth.entraId({ exchangeTimeout })`). */
  readonly exchangeTimeout?: Milliseconds | undefined;
}

export interface EntraTokenSourceOptions {
  readonly entra: ResolvedEntra;
  /** The process's variables: `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_FEDERATED_TOKEN_FILE`, `IDENTITY_ENDPOINT`, … */
  readonly environment: NodeJS.ProcessEnv;
  /** The connection's raw `fetch`: credential requests have their own timeouts, never the model's retries or breaker. */
  readonly fetch: typeof fetch;
  readonly clock?: Clock | undefined;
  /** Reads a token file (`token-file.ts` by default). */
  readonly readFile?: ((path: string, setting: string) => Promise<string>) | undefined;
}

/** What Azure OpenAI and AI Foundry accept a token for. */
export const DEFAULT_ENTRA_SCOPE = "https://cognitiveservices.azure.com/.default";
export const DEFAULT_AUTHORITY_HOST = "https://login.microsoftonline.com";
const IMDS = "http://169.254.169.254/metadata/identity/oauth2/token";
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MOST_SHOWN = 200;

const refused = (what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `Entra ID: ${what}` });

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

/** A tenant or client id that is one URL segment: anything else would change the URL it is put in. */
function identifierOf(value: string | undefined, name: string): string {
  if (!isSet(value) || !IDENTIFIER.test(value))
    throw refused(`${name} is missing or not an identifier`);
  return value;
}

/** The token of an answer: `access_token` and a lifetime from `expires_in` (seconds, a number or a text) or `expires_on`. */
function freshOf(body: unknown, nowMs: number): Fresh<string> {
  const token = isRecord(body) ? body.access_token : undefined;
  if (typeof token !== "string" || token === "")
    throw refused("the token endpoint answered no access_token");
  headerValueOf(token, "the token endpoint's access_token");
  const inSeconds = Number(isRecord(body) ? body.expires_in : undefined);
  const onSeconds = Number(isRecord(body) ? body.expires_on : undefined);
  const lifetimeMs =
    Number.isFinite(inSeconds) && inSeconds > 0 ? inSeconds * 1000 : onSeconds * 1000 - nowMs;
  if (!Number.isFinite(lifetimeMs) || lifetimeMs <= 0)
    throw refused("the token endpoint answered no usable expiry");
  return { value: token, lifetimeMs };
}

/** A refused exchange: the OAuth2 error and its first line, never what was sent. */
async function refusalOf(response: Response): Promise<ConfigError.ModelProvider> {
  const body: unknown = await response.json().catch(() => undefined);
  const code = isRecord(body) && typeof body.error === "string" ? body.error : "no error code";
  const text = isRecord(body) ? body.error_description : undefined;
  const detail = typeof text === "string" ? `: ${firstLineOf(text, MOST_SHOWN)}` : "";
  return refused(`the token endpoint answered ${String(response.status)} (${code}${detail})`);
}

export class EntraTokenSource {
  readonly #options: EntraTokenSourceOptions;
  readonly #clock: Clock;
  readonly #cache: RefreshingCache<string>;
  /** Entra ID's token endpoint. */
  readonly #exchangeFetch: CredentialFetch;
  /** A managed identity's endpoint. */
  readonly #metadataFetch: CredentialFetch;

  constructor(options: EntraTokenSourceOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
    const { entra } = options;
    this.#exchangeFetch = credentialFetchOf(
      options.fetch,
      this.#clock,
      entra.exchangeTimeout ?? DEFAULT_EXCHANGE_TIMEOUT,
      "Entra ID's token endpoint",
    );
    this.#metadataFetch = credentialFetchOf(
      options.fetch,
      this.#clock,
      entra.metadataTimeout ?? DEFAULT_METADATA_TIMEOUT,
      "the managed identity endpoint",
    );
    this.#cache = new RefreshingCache(() => this.#exchange(), this.#clock);
  }

  /** A bearer token with more than five minutes left. */
  token(): Promise<string> {
    return this.#cache.get();
  }

  /** The service refused `token` (401): it is not used again; one exchange follows the first caller to say so. */
  rejected(token: string): void {
    this.#cache.rejected((held) => held === token);
  }

  get #scope(): string {
    return this.#options.entra.scope ?? DEFAULT_ENTRA_SCOPE;
  }

  #exchange(): Promise<Fresh<string>> {
    const { entra, environment: env } = this.#options;
    if (isSet(entra.clientSecret)) return this.#oauth({ client_secret: entra.clientSecret });
    if (isSet(env.AZURE_FEDERATED_TOKEN_FILE))
      return this.#federated(env.AZURE_FEDERATED_TOKEN_FILE);
    return this.#managed();
  }

  /** The OAuth2 endpoint of the tenant, with the client's proof (`client_secret` or `client_assertion`). */
  async #oauth(proof: Readonly<Record<string, string>>): Promise<Fresh<string>> {
    const { entra, environment: env } = this.#options;
    const tenant = identifierOf(
      entra.tenantId ?? env.AZURE_TENANT_ID,
      "tenantId (AZURE_TENANT_ID)",
    );
    const clientId = identifierOf(
      entra.clientId ?? env.AZURE_CLIENT_ID,
      "clientId (AZURE_CLIENT_ID)",
    );
    const host = entra.authorityHost ?? env.AZURE_AUTHORITY_HOST ?? DEFAULT_AUTHORITY_HOST;
    if (!URL.canParse(host) || new URL(host).protocol !== "https:")
      throw refused("the authority host must be an https URL");
    const url = `${new URL(host).origin}/${tenant}/oauth2/v2.0/token`;
    const response = await this.#exchangeFetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        scope: this.#scope,
        ...proof,
      }).toString(),
    });
    if (!response.ok) throw await refusalOf(response);
    return freshOf(await response.json().catch(() => undefined), this.#clock.now().getTime());
  }

  /** AKS Workload Identity: the projected token, read afresh at each exchange, is the client's assertion. */
  async #federated(file: string): Promise<Fresh<string>> {
    const read = this.#options.readFile ?? readTokenFile;
    const assertion = (await read(file, "AZURE_FEDERATED_TOKEN_FILE")).trim();
    return this.#oauth({ client_assertion_type: ASSERTION_TYPE, client_assertion: assertion });
  }

  /** A managed identity: the App Service / Container Apps endpoint, else the instance metadata service. */
  async #managed(): Promise<Fresh<string>> {
    const { entra, environment: env } = this.#options;
    const resource = this.#scope.replace(/\/\.default$/, "");
    const clientId = entra.clientId ?? env.AZURE_CLIENT_ID;
    const { IDENTITY_ENDPOINT: endpoint, IDENTITY_HEADER: header } = env;
    const hosted = isSet(endpoint) && isSet(header);
    const base = hosted
      ? metadataUrlOf(endpoint, "azure-identity", "IDENTITY_ENDPOINT")
      : new URL(IMDS);
    base.searchParams.set("api-version", hosted ? "2019-08-01" : "2018-02-01");
    base.searchParams.set("resource", resource);
    if (isSet(clientId)) base.searchParams.set("client_id", identifierOf(clientId, "clientId"));
    const response = await this.#metadataFetch(base.href, {
      headers: hosted
        ? { "x-identity-header": headerValueOf(header, "IDENTITY_HEADER") }
        : { metadata: "true" },
    });
    if (!response.ok) throw await refusalOf(response);
    return freshOf(await response.json().catch(() => undefined), this.#clock.now().getTime());
  }
}
