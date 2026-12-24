/**
 * What `@agboss/core/cloud` publishes of AWS (#1625): Signature Version 4 with no SDK, the one implementation the
 * Bedrock driver, the S3 file driver and a generated OpenAPI client (`agboss generate openapi --auth aws-sigv4`) all
 * sign with, and the credential source behind `AwsAuth` (the process's keys, Pod Identity, IRSA, the task role, the
 * instance profile, an assumed role). Importing it has no side effects; the root entry never loads it.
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
