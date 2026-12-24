import { ConfigError } from "../core/error-families/config-errors.js";
import { systemClock, type Clock } from "../infrastructure/clock.js";
import type { Milliseconds } from "../units/index.js";
import {
  checkedKeys,
  ecsCredentials,
  environmentKeysOf,
  instanceCredentials,
  podIdentityCredentials,
  type MetadataIo,
} from "./aws-metadata.js";
import { signAwsRequest, type AwsTemporaryCredentials } from "./aws-sigv4.js";
import { awsHostOf, isRegionName } from "./aws-region.js";
import { credentialsOfStsXml, refusalOfStsXml } from "./aws-sts-xml.js";
import {
  credentialFetchOf,
  DEFAULT_EXCHANGE_TIMEOUT,
  DEFAULT_METADATA_TIMEOUT,
  type CredentialFetch,
} from "./credential-fetch.js";
import { readTokenFile } from "./token-file.js";
import { lastLinkOf } from "./credentials-unavailable.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { RefreshingCache, type Fresh } from "./refreshing-cache.js";

/**
 * Where an AWS call's keys come from (#1618), with no SDK. `AwsAuth.credentials(...)` are the keys the
 * application was given. `AwsAuth.iam()` finds them the way the SDKs do, from the process's variables and
 * the metadata services, in this order: the keys in `AWS_ACCESS_KEY_ID`; EKS Pod Identity; IRSA
 * (`AssumeRoleWithWebIdentity`); the ECS task role; the EC2 instance profile (IMDSv2). A `roleArn` then
 * exchanges those keys for the role's (`AssumeRole`, signed). Temporary keys are renewed five minutes
 * before they end, one exchange at a time, and ones that fail to renew are kept while they still hold.
 * A key that goes into a header (the key id, the session token) is printable ASCII or refused, naming where it
 * came from and never its value.
 */

/** The keys an application resolved from `AwsAuth`: its secrets read, its settings read. */
export type ResolvedAwsAuth =
  | {
      readonly kind: "iam";
      /** The driver's `auth` was left out: `AwsAuth.iam()` by default (review 0.1.4 M-5). */
      readonly defaulted?: true | undefined;
      readonly roleArn?: string | undefined;
      readonly externalId?: string | undefined;
      readonly roleSessionName?: string | undefined;
      /** How long a metadata service may take (`AwsAuth.iam({ metadataTimeout })`). */
      readonly metadataTimeout?: Milliseconds | undefined;
      /** How long STS may take (`AwsAuth.iam({ exchangeTimeout })`). */
      readonly exchangeTimeout?: Milliseconds | undefined;
    }
  | {
      readonly kind: "credentials";
      readonly keys: AwsTemporaryCredentials;
      readonly defaulted?: undefined;
      /** Keys given are used as they are: no role is assumed over them. */
      readonly roleArn?: undefined;
      readonly externalId?: undefined;
      readonly roleSessionName?: undefined;
      readonly metadataTimeout?: undefined;
      readonly exchangeTimeout?: undefined;
    };

/** What a credential source works with. */
export interface AwsCredentialSourceOptions {
  /** Read at every use: a getter gives keys that rotate. */
  readonly auth: ResolvedAwsAuth;
  readonly region: string;
  /** The process's variables (`ProviderSettingSource.env`): the chain reads them, nothing else does. */
  readonly environment: NodeJS.ProcessEnv;
  /**
   * The connection's raw `fetch`, never the model provider's: credential requests have their own timeouts
   * (`credential-fetch.ts`), and no model retry, rate limit or breaker.
   */
  readonly fetch: typeof fetch;
  readonly clock?: Clock | undefined;
  /** The framework's log: where having no credentials at all is said, once (review 0.1.4 M-5). */
  readonly log?: FrameworkLog | undefined;
  /** Reads a token file (`token-file.ts` by default). */
  readonly readFile?: ((path: string, setting: string) => Promise<string>) | undefined;
}

/** An `iam` auth that names a role to assume. */
interface AssumedRole {
  readonly roleArn: string;
  readonly externalId?: string | undefined;
  readonly roleSessionName?: string | undefined;
}

const STS_VERSION = "2011-06-15";
const DEFAULT_SESSION = "agboss";
const FOREVER = Number.POSITIVE_INFINITY;

const refused = (what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `AWS credentials: ${what}` });

/**
 * The STS endpoint of a region (China's partition has its own suffix). The last guard of what goes there: anything but a
 * region's name would send a workload's identity token to a host of its own.
 */
export function stsEndpointOf(region: string): string {
  if (!isRegionName(region)) throw refused("the region is not a region name (us-east-1)");
  return `https://${awsHostOf("sts", region)}/`;
}

/** What to set when there are no credentials at all (review 0.1.4 M-5). */
const ADVICE =
  "set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, give the driver AwsAuth.credentials(...), or AwsAuth.iam() on a cloud host";

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

/** The keys an application gave, fit for a header. */
const givenKeysOf = (keys: AwsTemporaryCredentials): AwsTemporaryCredentials =>
  checkedKeys(keys, {
    accessKeyId: "AwsAuth.credentials accessKeyId",
    sessionToken: "AwsAuth.credentials sessionToken",
  });

export class AwsCredentialSource {
  readonly #options: AwsCredentialSourceOptions;
  readonly #clock: Clock;
  /** The keys the chain finds. */
  readonly #base: RefreshingCache<AwsTemporaryCredentials>;
  /** The keys a call is signed with: the chain's, or the assumed role's. */
  readonly #top: RefreshingCache<AwsTemporaryCredentials>;
  /** The metadata services' requests. */
  readonly #metadataFetch: CredentialFetch;
  /** STS's requests. */
  readonly #stsFetch: CredentialFetch;

  constructor(options: AwsCredentialSourceOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
    this.#base = new RefreshingCache(() => this.#fromChain(), this.#clock);
    const { auth } = options;
    if (auth.kind === "credentials") givenKeysOf(auth.keys);
    this.#metadataFetch = credentialFetchOf(
      options.fetch,
      this.#clock,
      auth.metadataTimeout ?? DEFAULT_METADATA_TIMEOUT,
      "the AWS metadata service",
    );
    this.#stsFetch = credentialFetchOf(
      options.fetch,
      this.#clock,
      auth.exchangeTimeout ?? DEFAULT_EXCHANGE_TIMEOUT,
      "STS",
    );
    // the role `AssumeRole` exchanges the chain's keys for; none when the keys are the chain's own
    const role: AssumedRole | undefined = isSet(auth.roleArn)
      ? {
          roleArn: auth.roleArn,
          externalId: auth.externalId,
          roleSessionName: auth.roleSessionName,
        }
      : undefined;
    this.#top =
      role === undefined ? this.#base : new RefreshingCache(() => this.#assumed(role), this.#clock);
  }

  /** Keys with more than five minutes left, renewed once for every caller that waits. */
  async credentials(): Promise<AwsTemporaryCredentials> {
    const { auth } = this.#options;
    return auth.kind === "credentials" ? givenKeysOf(auth.keys) : await this.#top.get();
  }

  /** How long until the keys held are worth renewing (`RefreshingCache.nextRenewalInMs`). */
  nextRenewalInMs(): number | undefined {
    return this.#top.nextRenewalInMs();
  }

  /** The service refused `accessKeyId`'s keys (`ExpiredToken`): they are not used again; the next caller renews. */
  rejected(accessKeyId: string): void {
    this.#top.rejected((keys) => keys.accessKeyId === accessKeyId);
    this.#base.rejected((keys) => keys.accessKeyId === accessKeyId);
  }

  #io(): MetadataIo {
    return {
      fetch: this.#metadataFetch,
      readFile: this.#options.readFile ?? readTokenFile,
      environment: this.#options.environment,
    };
  }

  /** What a source's keys live: until their expiration on the wall clock, else for ever. */
  #fresh(keys: AwsTemporaryCredentials): Fresh<AwsTemporaryCredentials> {
    const lifetimeMs =
      keys.expiresAt === undefined ? FOREVER : keys.expiresAt - this.#clock.now().getTime();
    return { value: keys, lifetimeMs };
  }

  /** The base keys from the first source the process has. */
  async #fromChain(): Promise<Fresh<AwsTemporaryCredentials>> {
    const { environment: env } = this.#options;
    const io = this.#io();
    const keys = environmentKeysOf(env);
    if (keys !== undefined) return { value: keys, lifetimeMs: FOREVER };
    if (isSet(env.AWS_CONTAINER_CREDENTIALS_FULL_URI))
      return this.#fresh(await podIdentityCredentials(io, env.AWS_CONTAINER_CREDENTIALS_FULL_URI));
    if (isSet(env.AWS_WEB_IDENTITY_TOKEN_FILE) && isSet(env.AWS_ROLE_ARN))
      return this.#fresh(
        await this.#webIdentity(env.AWS_WEB_IDENTITY_TOKEN_FILE, env.AWS_ROLE_ARN),
      );
    // a web identity token with no role to exchange it for is half of IRSA: a mistake, never a fall through
    if (isSet(env.AWS_WEB_IDENTITY_TOKEN_FILE))
      throw refused("AWS_WEB_IDENTITY_TOKEN_FILE is set without AWS_ROLE_ARN");
    if (isSet(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI))
      return this.#fresh(await ecsCredentials(io, env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI));
    const { auth, log } = this.#options;
    const end = { defaulted: auth.defaulted === true, environment: env, log, advice: ADVICE };
    return this.#fresh(await lastLinkOf(() => instanceCredentials(io), end));
  }

  /** IRSA: the projected service-account token for the role's, one unsigned call to STS. */
  async #webIdentity(tokenFile: string, roleArn: string): Promise<AwsTemporaryCredentials> {
    const { environment: env, region } = this.#options;
    const token = (await this.#io().readFile(tokenFile, "AWS_WEB_IDENTITY_TOKEN_FILE")).trim();
    const body = new URLSearchParams({
      Action: "AssumeRoleWithWebIdentity",
      Version: STS_VERSION,
      RoleArn: roleArn,
      RoleSessionName: env.AWS_ROLE_SESSION_NAME ?? DEFAULT_SESSION,
      WebIdentityToken: token,
    }).toString();
    return await this.#sts(stsEndpointOf(region), body, {});
  }

  /** `AssumeRole` with the base keys: a signed call to STS. */
  async #assumed(auth: AssumedRole): Promise<Fresh<AwsTemporaryCredentials>> {
    const { region } = this.#options;
    const base = await this.#base.get();
    const endpoint = new URL(stsEndpointOf(region));
    const body = new URLSearchParams({
      Action: "AssumeRole",
      Version: STS_VERSION,
      RoleArn: auth.roleArn,
      RoleSessionName: auth.roleSessionName ?? DEFAULT_SESSION,
      ...(isSet(auth.externalId) ? { ExternalId: auth.externalId } : {}),
    }).toString();
    const headers = { "content-type": "application/x-www-form-urlencoded; charset=utf-8" };
    const signed = signAwsRequest(
      {
        method: "POST",
        host: endpoint.host,
        // Stryker disable next-line StringLiteral: equivalent: the canonical path of "" is "/" (canonicalPathOf)
        path: "/",
        headers,
        body,
        service: "sts",
        region,
        now: this.#clock.now(),
      },
      base,
    );
    return this.#fresh(await this.#sts(endpoint.href, body, signed));
  }

  async #sts(
    url: string,
    body: string,
    signed: Readonly<Record<string, string>>,
  ): Promise<AwsTemporaryCredentials> {
    const response = await this.#stsFetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8", ...signed },
      body,
    });
    const text = await response.text();
    if (!response.ok) throw refusalOfStsXml(response.status, text);
    return credentialsOfStsXml(text);
  }
}
