import type { OptionalSecretRef, SecretRef } from "../environments/env-ref.js";
import type { TextSetting } from "../models/model-driver.js";
import type { Milliseconds } from "../units/index.js";

/**
 * How a driver authenticates to a cloud (#1618): `AwsAuth`, `AzureAuth` and `GcpAuth` are plain frozen
 * data — no network, no crypto, nothing loaded with them. Each setting keeps its `env(…)` / `secret(…)`
 * reference, read once when the application starts; `agboss check` finds every one of them, so a static
 * secret that is unset fails closed, while a workload that signs with its role (`AwsAuth.iam()`,
 * `AzureAuth.entraId()`, `GcpAuth.workloadIdentity()`) needs none. The modules that sign and exchange
 * (`aws-sigv4.ts`, `aws-credentials.ts`, `azure-entra-auth.ts`, `gcp-auth.ts`) load on a first call.
 */

/**
 * How long a credential request may take, its body included (#1618). Credential requests go through a `fetch` of
 * their own — never the model provider's, so no model retry, rate limit or breaker — that follows no redirect.
 */
export interface MetadataTimeoutOption {
  /**
   * A metadata service: EC2's and Azure's IMDS, ECS, EKS Pod Identity, Azure's identity endpoint, Google's
   * metadata server. Default `seconds(1)`: a link-local service answers in milliseconds, so one that has not
   * answered in a second is not there.
   */
  readonly metadataTimeout?: Milliseconds;
}

/** How long a token exchange may take (see `MetadataTimeoutOption`). */
export interface ExchangeTimeoutOption {
  /** A token exchange over the internet: STS, Microsoft Entra ID, Google's OAuth2 endpoint. Default `seconds(10)`. */
  readonly exchangeTimeout?: Milliseconds;
}

/** AWS: the role the workload runs as, or the keys it was given. */
export type AwsAuth =
  | ({
      readonly kind: "iam";
      readonly roleArn?: TextSetting;
      readonly externalId?: TextSetting;
      readonly roleSessionName?: TextSetting;
    } & MetadataTimeoutOption &
      ExchangeTimeoutOption)
  | {
      readonly kind: "credentials";
      readonly accessKeyId: SecretRef;
      readonly secretAccessKey: SecretRef;
      readonly sessionToken?: SecretRef | OptionalSecretRef;
    };

/** What `AwsAuth.iam` takes: all optional; a `roleArn` is assumed with the keys the chain finds. */
export interface AwsIamOptions extends MetadataTimeoutOption, ExchangeTimeoutOption {
  readonly roleArn?: TextSetting;
  readonly externalId?: TextSetting;
  readonly roleSessionName?: TextSetting;
}

/** What `AwsAuth.credentials` takes. */
export interface AwsCredentialsOptions {
  readonly accessKeyId: SecretRef;
  readonly secretAccessKey: SecretRef;
  readonly sessionToken?: SecretRef | OptionalSecretRef;
}

/** Microsoft Azure: an API key, or an Entra ID identity. */
export type AzureAuth =
  | { readonly kind: "api-key"; readonly apiKey: SecretRef }
  | ({
      readonly kind: "entra-id";
      readonly clientId?: TextSetting;
      readonly tenantId?: TextSetting;
      readonly clientSecret?: SecretRef;
      readonly scope?: TextSetting;
      readonly authorityHost?: TextSetting;
    } & MetadataTimeoutOption &
      ExchangeTimeoutOption);

/** What `AzureAuth.entraId` takes. */
export interface AzureEntraOptions extends MetadataTimeoutOption, ExchangeTimeoutOption {
  readonly clientId?: TextSetting;
  readonly tenantId?: TextSetting;
  readonly clientSecret?: SecretRef;
  readonly scope?: TextSetting;
  readonly authorityHost?: TextSetting;
}

/** Google Cloud: a service-account key, or the workload's own identity. */
export type GcpAuth =
  | ({
      readonly kind: "service-account";
      readonly credentials: SecretRef;
      readonly tokenUrl?: TextSetting;
      readonly scopes?: readonly string[];
    } & ExchangeTimeoutOption)
  | ({
      readonly kind: "workload-identity";
      readonly serviceAccountEmail?: TextSetting;
      readonly scopes?: readonly string[];
    } & MetadataTimeoutOption);

/** What `GcpAuth.serviceAccount` takes besides the key. */
export interface GcpServiceAccountOptions extends ExchangeTimeoutOption {
  readonly tokenUrl?: TextSetting;
  readonly scopes?: readonly string[];
}

/** What `GcpAuth.workloadIdentity` takes. */
export interface GcpWorkloadIdentityOptions extends MetadataTimeoutOption {
  readonly serviceAccountEmail?: TextSetting;
  readonly scopes?: readonly string[];
}

/** A descriptor with the options that are set: an unset one is left out, and the whole is frozen. */
function frozen<T extends { readonly kind: string }>(kind: T["kind"], fields: object): T {
  const set = Object.entries(fields).filter(([, value]) => value !== undefined);
  return Object.freeze({ kind, ...Object.fromEntries(set) }) as T;
}

const listFrozen = (scopes: readonly string[] | undefined): object =>
  scopes === undefined ? {} : { scopes: Object.freeze([...scopes]) };

export const AwsAuth = {
  /** The role the workload runs as: environment keys, EKS Pod Identity, IRSA, the ECS task role or the EC2 instance profile; `roleArn` assumes a role over them. */
  iam: (options: AwsIamOptions = {}): AwsAuth => frozen<AwsAuth>("iam", options),
  /** Keys held in secrets (`secret("AWS_ACCESS_KEY_ID")`): never looked for on the machine. */
  credentials: (options: AwsCredentialsOptions): AwsAuth => frozen<AwsAuth>("credentials", options),
};

export const AzureAuth = {
  /** An Azure OpenAI key, sent as `api-key`. */
  apiKey: (apiKey: SecretRef): AzureAuth => frozen<AzureAuth>("api-key", { apiKey }),
  /** A Microsoft Entra ID bearer token: a service principal's secret, Workload Identity or a managed identity. */
  entraId: (options: AzureEntraOptions = {}): AzureAuth => frozen<AzureAuth>("entra-id", options),
};

export const GcpAuth = {
  /** A service-account key (its JSON) held in a secret. */
  serviceAccount: (credentials: SecretRef, options: GcpServiceAccountOptions = {}): GcpAuth =>
    frozen<GcpAuth>("service-account", {
      credentials,
      tokenUrl: options.tokenUrl,
      exchangeTimeout: options.exchangeTimeout,
      ...listFrozen(options.scopes),
    }),
  /** The identity GKE and Compute Engine give the workload through the metadata server. */
  workloadIdentity: (options: GcpWorkloadIdentityOptions = {}): GcpAuth =>
    frozen<GcpAuth>("workload-identity", {
      serviceAccountEmail: options.serviceAccountEmail,
      metadataTimeout: options.metadataTimeout,
      ...listFrozen(options.scopes),
    }),
};
