import { ConfigError } from "../../core/error-families/config-errors.js";
import { isRegionName } from "../../cloud/aws-region.js";
import type { ProviderConnection } from "../handler.js";
import {
  AwsCredentialSource,
  type DriverCredentialSourceOptions,
  type ResolvedAwsAuth,
} from "../../cloud/aws-credentials.js";
import type { AwsAuth } from "../../cloud/auth-descriptors.js";
import type { BedrockProtocol } from "./bedrock-handler.js";

/** The auth a connection was made with, read: its secrets and settings are in the connection. */
export function resolvedAwsAuthOf(auth: AwsAuth, connection: ProviderConnection): ResolvedAwsAuth {
  const { parameters = {}, secrets = {} } = connection;
  if (auth.kind === "iam")
    return {
      kind: "iam",
      roleArn: parameters.roleArn,
      externalId: parameters.externalId,
      roleSessionName: parameters.roleSessionName,
      metadataTimeout: auth.metadataTimeout,
      exchangeTimeout: auth.exchangeTimeout,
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
  if (!isRegionName(region))
    throw new ConfigError.ModelProvider({
      message: `${connection.provider}: the AWS region is missing or not a region name (us-east-1)`,
    });
  return region;
}

/** The credential source of a connection: its requests on the connection's raw transport, never the model's `fetch`. */
export function credentialSourceOf(
  protocol: Pick<BedrockProtocol, "auth" | "authDefaulted">,
  connection: ProviderConnection,
): AwsCredentialSource {
  const options: DriverCredentialSourceOptions = {
    // read at every use: keys a cloud store rotates are the next request's (#1619)
    get auth() {
      return resolvedAwsAuthOf(protocol.auth, connection);
    },
    isAuthDefaulted: protocol.authDefaulted,
    log: connection.log,
    region: regionOf(connection),
    environment: connection.environment ?? {},
    // the raw transport: credential requests have their own timeouts, never the model's retries or breaker
    fetch: connection.send,
    clock: connection.clock,
  };
  return new AwsCredentialSource(options);
}
