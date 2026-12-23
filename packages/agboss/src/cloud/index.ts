/**
 * `@agboss/core/cloud` (#1619): the cloud secret stores an application's secrets can live in — AWS Secrets Manager,
 * Google Secret Manager, HashiCorp Vault, or a `SecretSourceProvider` of your own — and the call that tells a rotating
 * secret its holder was refused. Bound to an application's `defineEnv` with `configureSecrets` (the root entry).
 * Importing it has no side effects: every store is a frozen descriptor until the application starts.
 */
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
