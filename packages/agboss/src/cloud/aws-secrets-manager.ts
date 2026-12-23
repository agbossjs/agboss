import { AwsAuth } from "./auth-descriptors.js";
import { awsSettingsOf } from "./auth-settings.js";
import { AwsCredentialSource } from "./aws-credentials.js";
import { signAwsRequest, type AwsTemporaryCredentials } from "./aws-sigv4.js";
import { prefixed, required, resolvedAwsOf } from "./db-auth-resolve.js";
import {
  DEFAULT_REFRESH_INTERVAL,
  type RefreshInterval,
  type SecretDriver,
  type SecretDriverContext,
} from "./secret-driver.js";
import { ownStoreError, secretRequest, withCredential } from "./secret-request.js";
import { seconds, type Milliseconds } from "../units/index.js";
import type { TextSetting } from "../models/model-driver.js";
import { isRecord } from "../models/calls/event-stream.js";
import type {
  SecretSourceProvider,
  SecretTarget,
  SecretValueLease,
} from "../environments/secret-runtime.js";
import { secureEndpointOf } from "./secure-endpoint.js";

/**
 * AWS Secrets Manager with no SDK (#1619): `GetSecretValue` over the JSON protocol, signed with the keys of
 * `AwsAuth` (the role of the workload by default), for the version stage the binding asks (`AWSCURRENT` unless it
 * says another). Its answer is the secret's text, whole: a JSON key is read out of it by the manager.
 */

export interface AwsSecretsManagerOptions {
  readonly region: TextSetting;
  /** Default `AwsAuth.iam()`. */
  readonly auth?: AwsAuth;
  /** A local emulator or a VPC endpoint; default the region's public one. */
  readonly endpoint?: TextSetting;
  /** Default fifteen minutes; `Ttl.Forever` asks once, at start: it pins no version. */
  readonly refreshInterval?: RefreshInterval;
  /** How long one request may take; default ten seconds. */
  readonly timeout?: Milliseconds;
}

const WHAT = "AWS Secrets Manager";
const NO_VALUE = `${WHAT} answered no secret value`;

/** The region's public endpoint (China's partition has its own suffix). */
const defaultEndpointOf = (region: string): string =>
  `https://secretsmanager.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}/`;

/** The secret's text from an answer: `SecretString`, or `SecretBinary` as UTF-8. */
function leaseOf(text: string): SecretValueLease {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // no cause: the parser's message quotes the text
    throw ownStoreError({ message: NO_VALUE });
  }
  if (!isRecord(body)) throw ownStoreError({ message: NO_VALUE });
  const { SecretString: string, SecretBinary: binary, VersionId: version } = body;
  const value =
    typeof string === "string"
      ? string
      : typeof binary === "string"
        ? Buffer.from(binary, "base64").toString("utf8")
        : undefined;
  if (value === undefined) throw ownStoreError({ message: NO_VALUE });
  return { value, version: typeof version === "string" ? version : undefined };
}

/** `GetSecretValue` of `target`, signed. */
function signedInit(
  target: SecretTarget,
  by: {
    readonly endpoint: URL;
    readonly region: string;
    readonly now: Date;
    readonly credentials: AwsTemporaryCredentials;
  },
): RequestInit {
  const body = JSON.stringify({
    SecretId: target.secretId,
    ...(target.versionId === undefined ? {} : { VersionId: target.versionId }),
    ...(target.version === undefined ? {} : { VersionStage: target.version }),
  });
  const headers = {
    "content-type": "application/x-amz-json-1.1",
    "x-amz-target": "secretsmanager.GetSecretValue",
  };
  const { endpoint, region, now, credentials } = by;
  const { host, pathname: path } = endpoint;
  const signed = signAwsRequest(
    { method: "POST", host, path, headers, body, service: "secretsmanager", region, now },
    credentials,
  );
  return { method: "POST", headers: { ...headers, ...signed }, body };
}

function storeOf(
  auth: AwsAuth,
  resolved: Readonly<Record<string, string | undefined>>,
  timeout: Milliseconds,
  context: SecretDriverContext,
): SecretSourceProvider {
  const region = required(resolved, "region");
  const endpoint = secureEndpointOf(
    resolved.endpoint ?? defaultEndpointOf(region),
    "AwsSecretsManagerProvider endpoint",
    "option",
  );
  const keys = new AwsCredentialSource({
    auth: resolvedAwsOf(auth, resolved),
    region,
    environment: context.environment,
    fetch: context.fetch,
    clock: context.clock,
  });
  return {
    kind: "aws-secrets-manager",
    describes: WHAT,
    async resolve(target, call) {
      const credentials = await withCredential(WHAT, call.signal, () => keys.credentials());
      const init = signedInit(target, { endpoint, region, now: call.clock.now(), credentials });
      const text = await secretRequest({
        fetch: call.fetch,
        clock: call.clock,
        signal: call.signal,
        timeout,
        what: WHAT,
        url: endpoint.href,
        init,
      });
      return leaseOf(text);
    },
  };
}

export function AwsSecretsManagerProvider(options: AwsSecretsManagerOptions): SecretDriver {
  const auth = options.auth ?? AwsAuth.iam();
  const settings = awsSettingsOf(auth);
  const timeout = options.timeout ?? seconds(10);
  const place = {
    region: options.region,
    ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
  };
  return Object.freeze({
    kind: "aws-secrets-manager",
    describes: `aws-secrets-manager (${settings.label})`,
    refreshInterval: options.refreshInterval ?? DEFAULT_REFRESH_INTERVAL,
    supportsVersionId: true,
    place: Object.freeze(place),
    parameters: Object.freeze({
      ...place,
      ...prefixed("aws.", settings.parameters),
    }),
    secrets: Object.freeze(prefixed("aws.", settings.secrets)),
    create: (resolved, context) => storeOf(auth, resolved, timeout, context),
  } satisfies SecretDriver);
}
