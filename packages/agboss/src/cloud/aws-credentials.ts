import { readFile } from "node:fs/promises";
import { systemClock, type Clock } from "../infrastructure/clock.js";
import {
  ecsCredentials,
  instanceCredentials,
  podIdentityCredentials,
  type MetadataIo,
} from "./aws-metadata.js";
import { signAwsRequest, type AwsTemporaryCredentials } from "./aws-sigv4.js";
import { credentialsOfStsXml, refusalOfStsXml } from "./aws-sts-xml.js";
import { RefreshingCache, type Fresh } from "./refreshing-cache.js";

/**
 * Where an AWS call's keys come from (#1618), with no SDK. `AwsAuth.credentials(...)` are the keys the
 * application was given. `AwsAuth.iam()` finds them the way the SDKs do, from the process's variables and
 * the metadata services, in this order: the keys in `AWS_ACCESS_KEY_ID`; EKS Pod Identity; IRSA
 * (`AssumeRoleWithWebIdentity`); the ECS task role; the EC2 instance profile (IMDSv2). A `roleArn` then
 * exchanges those keys for the role's (`AssumeRole`, signed). Temporary keys are renewed five minutes
 * before they end, one exchange at a time, and ones that fail to renew are kept while they still hold.
 */

/** The keys an application resolved from `AwsAuth`: its secrets read, its settings read. */
export type ResolvedAwsAuth =
  | {
      readonly kind: "iam";
      readonly roleArn?: string | undefined;
      readonly externalId?: string | undefined;
      readonly roleSessionName?: string | undefined;
    }
  | {
      readonly kind: "credentials";
      readonly keys: AwsTemporaryCredentials;
      /** Keys given are used as they are: no role is assumed over them. */
      readonly roleArn?: undefined;
      readonly externalId?: undefined;
      readonly roleSessionName?: undefined;
    };

/** What a credential source works with. */
export interface AwsCredentialSourceOptions {
  readonly auth: ResolvedAwsAuth;
  readonly region: string;
  /** The process's variables (`ProviderSettingSource.env`): the chain reads them, nothing else does. */
  readonly environment: NodeJS.ProcessEnv;
  /** The provider's own `fetch`: its timeout, retries and breaker. */
  readonly fetch: typeof fetch;
  readonly clock?: Clock | undefined;
  readonly readFile?: ((path: string) => Promise<string>) | undefined;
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

/** The STS endpoint of a region (China's partition has its own suffix). */
export const stsEndpointOf = (region: string): string =>
  `https://sts.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}/`;

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

export class AwsCredentialSource {
  readonly #options: AwsCredentialSourceOptions;
  readonly #clock: Clock;
  /** The keys the chain finds. */
  readonly #base: RefreshingCache<AwsTemporaryCredentials>;
  /** The keys a call is signed with: the chain's, or the assumed role's. */
  readonly #top: RefreshingCache<AwsTemporaryCredentials>;

  constructor(options: AwsCredentialSourceOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
    this.#base = new RefreshingCache(() => this.#fromChain(), this.#clock);
    const { auth } = options;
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
  credentials(): Promise<AwsTemporaryCredentials> {
    const { auth } = this.#options;
    return auth.kind === "credentials" ? Promise.resolve(auth.keys) : this.#top.get();
  }

  /** The service refused `accessKeyId`'s keys (`ExpiredToken`): they are not used again; the next caller renews. */
  rejected(accessKeyId: string): void {
    this.#top.rejected((keys) => keys.accessKeyId === accessKeyId);
    this.#base.rejected((keys) => keys.accessKeyId === accessKeyId);
  }

  #io(): MetadataIo {
    return {
      fetch: this.#options.fetch,
      readFile: this.#options.readFile ?? ((path) => readFile(path, "utf8")),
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
    if (isSet(env.AWS_ACCESS_KEY_ID) && isSet(env.AWS_SECRET_ACCESS_KEY))
      return {
        value: {
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
          ...(isSet(env.AWS_SESSION_TOKEN) ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
        },
        lifetimeMs: FOREVER,
      };
    if (isSet(env.AWS_CONTAINER_CREDENTIALS_FULL_URI))
      return this.#fresh(await podIdentityCredentials(io, env.AWS_CONTAINER_CREDENTIALS_FULL_URI));
    if (isSet(env.AWS_WEB_IDENTITY_TOKEN_FILE) && isSet(env.AWS_ROLE_ARN))
      return this.#fresh(
        await this.#webIdentity(env.AWS_WEB_IDENTITY_TOKEN_FILE, env.AWS_ROLE_ARN),
      );
    if (isSet(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI))
      return this.#fresh(await ecsCredentials(io, env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI));
    return this.#fresh(await instanceCredentials(io));
  }

  /** IRSA: the projected service-account token for the role's, one unsigned call to STS. */
  async #webIdentity(tokenFile: string, roleArn: string): Promise<AwsTemporaryCredentials> {
    const { environment: env, region } = this.#options;
    const token = (await this.#io().readFile(tokenFile)).trim();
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
    const response = await this.#options.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8", ...signed },
      body,
    });
    const text = await response.text();
    if (!response.ok) throw refusalOfStsXml(response.status, text);
    return credentialsOfStsXml(text);
  }
}
