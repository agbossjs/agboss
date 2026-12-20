import { ConfigError } from "../../core/error-families/config-errors.js";
import type { ProviderConnection } from "../handler.js";
import { AwsCredentialSource, type ResolvedAwsAuth } from "../../cloud/aws-credentials.js";

/** The auth a connection was made with, read: its secrets and settings are in the connection. */
export function resolvedAwsAuthOf(
  kind: "iam" | "credentials",
  connection: ProviderConnection,
): ResolvedAwsAuth {
  const { parameters = {}, secrets = {} } = connection;
  if (kind === "iam")
    return {
      kind: "iam",
      roleArn: parameters.roleArn,
      externalId: parameters.externalId,
      roleSessionName: parameters.roleSessionName,
    };
  const { accessKeyId, secretAccessKey, sessionToken } = secrets;
  if (accessKeyId === undefined || secretAccessKey === undefined)
    throw new ConfigError.ModelProvider({
      message: `${connection.provider}: AwsAuth.credentials has no access key (its secrets are not set)`,
    });
  return { kind: "credentials", keys: { accessKeyId, secretAccessKey, sessionToken } };
}

/** The region of a connection: a plain identifier (it is put in a host name). */
export function regionOf(connection: ProviderConnection): string {
  const region = connection.parameters?.region;
  // Stryker disable next-line ConditionalExpression: equivalent: an undefined region fails the pattern too (RegExp.test reads it as "undefined"); the check narrows the type
  if (region === undefined || !/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region))
    throw new ConfigError.ModelProvider({
      message: `${connection.provider}: the AWS region is missing or not a region name (us-east-1)`,
    });
  return region;
}

/** The credential source of a connection. */
export function credentialSourceOf(
  kind: "iam" | "credentials",
  connection: ProviderConnection,
): AwsCredentialSource {
  return new AwsCredentialSource({
    auth: resolvedAwsAuthOf(kind, connection),
    region: regionOf(connection),
    environment: connection.environment ?? {},
    fetch: connection.fetch,
    clock: connection.clock,
  });
}
