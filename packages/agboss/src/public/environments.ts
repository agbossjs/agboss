// the environment readers and secrets of the root entry (`defineEnv` and its types are exported beside them)
export { env, secret, Secret } from "../environments/index.js";
// how a cloud driver authenticates (#1618): plain data, nothing loaded with it
export {
  AwsAuth,
  AzureAuth,
  GcpAuth,
  type AwsCredentialsOptions,
  type AwsIamOptions,
  type AzureEntraOptions,
  type ExchangeTimeoutOption,
  type GcpServiceAccountOptions,
  type GcpWorkloadIdentityOptions,
  type MetadataTimeoutOption,
} from "../cloud/auth-descriptors.js";
