/**
 * `@agboss/core/cloud`: what the framework publishes of the clouds. Importing it has no side effects (every store is a
 * frozen descriptor until the application starts); the root entry never loads it.
 *
 * - AWS signing (#1625): Signature Version 4 with no SDK, the one implementation the Bedrock driver, the S3 file driver
 *   and a generated OpenAPI client (`agboss generate openapi --auth aws-sigv4`) all sign with, and the credential source
 *   behind `AwsAuth` (the process's keys, Pod Identity, IRSA, the task role, the instance profile, an assumed role).
 * - Secret stores (#1619): AWS Secrets Manager, Google Secret Manager, HashiCorp Vault, or a `SecretSourceProvider` of
 *   your own, and the call that tells a rotating secret its holder was refused. Bound to an application's `defineEnv`
 *   with `configureSecrets` (the root entry).
 */
export {
  amzDateOf,
  presignAwsUrl,
  signAwsRequest,
  type AwsPresignRequest,
  type AwsSignableRequest,
  type AwsTemporaryCredentials,
  type QueryParameters,
} from "./aws-sigv4.js";
export {
  AwsCredentialSource,
  type AwsCredentialSourceOptions,
  type ResolvedAwsAuth,
} from "./aws-credentials.js";
export { awsCredentialSourceOf } from "./aws-process-source.js";
export { AwsSecretsManagerProvider, type AwsSecretsManagerOptions } from "./aws-secrets-manager.js";
export { GcpSecretManagerProvider, type GcpSecretManagerOptions } from "./gcp-secret-manager.js";
export { VaultSecretProvider, type VaultAuth, type VaultSecretOptions } from "./vault-secrets.js";
export type { RefreshInterval, SecretDriver, SecretDriverContext } from "./secret-driver.js";
export { SecretStoreError, type SecretStoreErrorOptions } from "./secret-request.js";
export {
  secretInvalidate,
  type SecretSourceProvider,
  type SecretTarget,
  type SecretValueLease,
} from "../environments/secret-runtime.js";
