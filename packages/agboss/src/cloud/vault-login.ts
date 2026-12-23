import { ConfigError } from "../core/error-families/config-errors.js";
import type { SecretRef, OptionalSecretRef } from "../environments/env-ref.js";
import type { TextSetting } from "../models/model-driver.js";
import { AwsAuth } from "./auth-descriptors.js";
import { awsSettingsOf } from "./auth-settings.js";
import { AwsCredentialSource } from "./aws-credentials.js";
import { prefixed, required, resolvedAwsOf, type Resolved } from "./db-auth-resolve.js";
import type { SecretDriverContext } from "./secret-driver.js";
import { readTokenFile } from "./token-file.js";
import type { VaultLogin } from "./vault-auth.js";

/** How `VaultSecretProvider` logs in (#1619): the descriptor, the settings it reads at start, and the login made of them. */

const SERVICE_ACCOUNT_JWT = "/var/run/secrets/kubernetes.io/serviceaccount/token";

export type VaultAuth =
  | { readonly kind: "token"; readonly token: SecretRef }
  | {
      readonly kind: "kubernetes";
      readonly role: TextSetting;
      /** Default `kubernetes`. */
      readonly mount?: string;
      /** Default the service account's projected token. */
      readonly jwtPath?: TextSetting;
    }
  | {
      readonly kind: "aws-iam";
      readonly role: TextSetting;
      /** Default `aws`. */
      readonly mount?: string;
      /** The value of `X-Vault-AWS-IAM-Server-ID`. */
      readonly headerValue?: TextSetting;
      /** Default `AwsAuth.iam()`. */
      readonly awsAuth?: AwsAuth;
    };

/** The settings and secrets of the login, by the keys `create` is given them under. */
export function loginFields(auth: VaultAuth): {
  parameters: Record<string, TextSetting>;
  secrets: Record<string, SecretRef | OptionalSecretRef>;
  label: string;
} {
  if (auth.kind === "token")
    return { parameters: {}, secrets: { "vault.token": auth.token }, label: "token" };
  if (auth.kind === "kubernetes")
    return {
      parameters: {
        "vault.role": auth.role,
        ...(auth.jwtPath === undefined ? {} : { "vault.jwtPath": auth.jwtPath }),
      },
      secrets: {},
      label: "kubernetes",
    };
  const aws = awsSettingsOf(auth.awsAuth ?? AwsAuth.iam());
  return {
    parameters: {
      "vault.role": auth.role,
      ...(auth.headerValue === undefined ? {} : { "vault.headerValue": auth.headerValue }),
      ...prefixed("aws.", aws.parameters),
    },
    secrets: prefixed("aws.", aws.secrets),
    label: "aws-iam",
  };
}

export function loginOf(
  auth: VaultAuth,
  resolved: Resolved,
  context: SecretDriverContext,
  address: URL,
): VaultLogin {
  if (auth.kind === "token") return { kind: "token", token: required(resolved, "vault.token") };
  const role = required(resolved, "vault.role");
  if (auth.kind === "kubernetes") {
    const path = resolved["vault.jwtPath"] ?? SERVICE_ACCOUNT_JWT;
    const read = context.readFile ?? readTokenFile;
    return {
      kind: "kubernetes",
      mount: auth.mount ?? "kubernetes",
      role,
      jwt: () => read(path, "VaultSecretProvider jwtPath"),
    };
  }
  if (resolved["vault.headerValue"] === undefined && address.protocol !== "http:")
    throw new ConfigError.Option({
      message:
        "VaultSecretProvider: an AWS IAM login to a Vault that is not on this machine needs headerValue (X-Vault-AWS-IAM-Server-ID): without it the signed request can be replayed against the real Vault by whoever receives it",
    });
  const keys = new AwsCredentialSource({
    auth: resolvedAwsOf(auth.awsAuth ?? AwsAuth.iam(), resolved),
    region: "us-east-1",
    environment: context.environment,
    fetch: context.fetch,
    clock: context.clock,
  });
  return {
    kind: "aws-iam",
    mount: auth.mount ?? "aws",
    role,
    serverId: resolved["vault.headerValue"],
    keys,
  };
}
