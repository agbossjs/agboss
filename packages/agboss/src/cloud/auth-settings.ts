import type { OptionalSecretRef, SecretRef } from "../environments/env-ref.js";
import type { TextSetting } from "../models/model-driver.js";
import type { AwsAuth, AzureAuth, GcpAuth } from "./auth-descriptors.js";

/**
 * What a driver keeps of an auth descriptor (#1618): its settings (read from the process when the
 * application starts, `env(…)` by `env(…)`) and its secrets, in the shape `ModelDriverSettings` has —
 * so a missing variable fails closed, naming only the variable, and an `iam` or `entra-id` descriptor
 * asks the process for none. The line `agboss describe` shows for it never holds a value.
 */

/** The settings and secrets of a descriptor. */
export interface AuthSettings {
  readonly parameters: Readonly<Record<string, TextSetting>>;
  readonly secrets: Readonly<Record<string, SecretRef | OptionalSecretRef>>;
  /** The key a driver sends as its own (`api-key`), when the descriptor is a plain key. */
  readonly apiKey?: SecretRef;
  /** What `agboss describe` says: `aws-iam`, `azure-entra-id`, … */
  readonly label: string;
}

const defined = <T>(fields: Readonly<Record<string, T | undefined>>): Record<string, T> =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Record<
    string,
    T
  >;

export function awsSettingsOf(auth: AwsAuth): AuthSettings {
  if (auth.kind === "iam")
    return {
      parameters: defined({
        roleArn: auth.roleArn,
        externalId: auth.externalId,
        roleSessionName: auth.roleSessionName,
      }),
      secrets: {},
      label: "aws-iam",
    };
  return {
    parameters: {},
    secrets: defined({
      accessKeyId: auth.accessKeyId,
      secretAccessKey: auth.secretAccessKey,
      sessionToken: auth.sessionToken,
    }),
    label: "aws-credentials",
  };
}

export function azureSettingsOf(auth: AzureAuth): AuthSettings {
  if (auth.kind === "api-key")
    return { parameters: {}, secrets: {}, apiKey: auth.apiKey, label: "azure-api-key" };
  return {
    parameters: defined({
      clientId: auth.clientId,
      tenantId: auth.tenantId,
      scope: auth.scope,
      authorityHost: auth.authorityHost,
    }),
    secrets: defined({ clientSecret: auth.clientSecret }),
    label: "azure-entra-id",
  };
}

export function gcpSettingsOf(auth: GcpAuth): AuthSettings {
  if (auth.kind === "service-account")
    return {
      parameters: defined({ tokenUrl: auth.tokenUrl }),
      secrets: {},
      apiKey: auth.credentials,
      label: "gcp-service-account",
    };
  return {
    parameters: defined({ serviceAccountEmail: auth.serviceAccountEmail }),
    secrets: {},
    label: "gcp-workload-identity",
  };
}
