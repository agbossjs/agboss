import { ConfigError } from "../core/error-families/config-errors.js";
import { isRecord } from "../models/calls/event-stream.js";
import type { AwsTemporaryCredentials } from "./aws-sigv4.js";
import { headerValueOf, type CredentialFetch } from "./credential-fetch.js";
import { firstLineOf } from "./first-line.js";
import { metadataUrlOf } from "./metadata-hosts.js";

/**
 * The AWS container and instance metadata services (#1618): EKS Pod Identity, the ECS task role and EC2's
 * IMDSv2. Each answers the same JSON of credentials; the URL a variable names is followed only when it is
 * a link-local address (`metadata-hosts.ts`). Every request goes through the credential `fetch`
 * (`credential-fetch.ts`): its own timeout, no redirect, never the model's retries or breaker.
 */

const IMDS = "http://169.254.169.254";
const ECS = "http://169.254.170.2";
const TOKEN_TTL_SECONDS = "21600";

/** What the metadata services need of their surroundings. */
export interface MetadataIo {
  readonly fetch: CredentialFetch;
  /** Reads the token file at `path`, which the variable `setting` names (`token-file.ts`). */
  readonly readFile: (path: string, setting: string) => Promise<string>;
  readonly environment: NodeJS.ProcessEnv;
}

const refused = (what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `AWS credentials: ${what}` });

/** Keys as they go on the wire: the key id and the session token are header values, each refused by its setting. */
export function checkedKeys(
  keys: AwsTemporaryCredentials,
  settings: { readonly accessKeyId: string; readonly sessionToken: string },
): AwsTemporaryCredentials {
  headerValueOf(keys.accessKeyId, settings.accessKeyId);
  if (keys.sessionToken !== undefined) headerValueOf(keys.sessionToken, settings.sessionToken);
  return keys;
}

/** The keys an application gave, fit for a header. */
export const givenKeysOf = (keys: AwsTemporaryCredentials): AwsTemporaryCredentials =>
  checkedKeys(keys, {
    accessKeyId: "AwsAuth.credentials accessKeyId",
    sessionToken: "AwsAuth.credentials sessionToken",
  });

/**
 * The keys of the process's environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`); none
 * when neither is set. A key id with no secret, or a secret with no key id, is a mistake, never a reason to look
 * elsewhere: it fails closed.
 */
export function environmentKeysOf(env: NodeJS.ProcessEnv): AwsTemporaryCredentials | undefined {
  const { AWS_ACCESS_KEY_ID: keyId, AWS_SECRET_ACCESS_KEY: secret, AWS_SESSION_TOKEN: token } = env;
  if (isSet(keyId) && isSet(secret))
    return checkedKeys(
      {
        accessKeyId: keyId,
        secretAccessKey: secret,
        ...(isSet(token) ? { sessionToken: token } : {}),
      },
      { accessKeyId: "AWS_ACCESS_KEY_ID", sessionToken: "AWS_SESSION_TOKEN" },
    );
  if (isSet(keyId) || isSet(secret))
    throw refused("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are set one without the other");
  return undefined;
}

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

/** The credentials of the JSON the container and instance services answer. */
export function credentialsOfJson(body: unknown): AwsTemporaryCredentials {
  if (!isRecord(body)) throw refused("the metadata service answered no credentials");
  const { AccessKeyId: accessKeyId, SecretAccessKey: secretAccessKey, Token: token } = body;
  const expiration = Date.parse(String(body.Expiration));
  if (typeof accessKeyId !== "string" || typeof secretAccessKey !== "string")
    throw refused("the metadata service answered no credentials");
  return {
    accessKeyId: headerValueOf(accessKeyId, "the metadata service's AccessKeyId"),
    secretAccessKey,
    ...(typeof token === "string"
      ? { sessionToken: headerValueOf(token, "the metadata service's Token") }
      : {}),
    ...(Number.isNaN(expiration) ? {} : { expiresAt: expiration }),
  };
}

async function jsonOf(response: Response, what: string): Promise<unknown> {
  if (!response.ok) throw refused(`${what} answered ${String(response.status)}`);
  return await response.json().catch(() => undefined);
}

/**
 * The container agent's bearer: the token file `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` names, else the token
 * `AWS_CONTAINER_AUTHORIZATION_TOKEN` holds, trimmed; none when neither is set. One that a header cannot carry
 * is refused naming its variable.
 */
async function containerBearerOf(io: MetadataIo): Promise<Record<string, string>> {
  const { AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: file, AWS_CONTAINER_AUTHORIZATION_TOKEN: token } =
    io.environment;
  const [bearer, setting] =
    file === undefined || file === ""
      ? [token?.trim(), "AWS_CONTAINER_AUTHORIZATION_TOKEN"]
      : [
          (await io.readFile(file, "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE")).trim(),
          "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
        ];
  return bearer === undefined || bearer === ""
    ? {}
    : { authorization: headerValueOf(bearer, setting) };
}

/** EKS Pod Identity: `fullUri` (`AWS_CONTAINER_CREDENTIALS_FULL_URI`), the bearer in the file `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` names. */
export async function podIdentityCredentials(
  io: MetadataIo,
  fullUri: string,
): Promise<AwsTemporaryCredentials> {
  const url = metadataUrlOf(fullUri, "pod-identity", "AWS_CONTAINER_CREDENTIALS_FULL_URI");
  const response = await io.fetch(url.href, { headers: await containerBearerOf(io) });
  return credentialsOfJson(await jsonOf(response, "the Pod Identity agent"));
}

/** The ECS task role: `relative` (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`) against the task's own fixed address. */
export async function ecsCredentials(
  io: MetadataIo,
  relative: string,
): Promise<AwsTemporaryCredentials> {
  // a path on the fixed host: a relative URI never names another host
  const url = `${ECS}${relative.startsWith("/") ? "" : "/"}${relative}`;
  const response = await io.fetch(url, { headers: await containerBearerOf(io) });
  return credentialsOfJson(await jsonOf(response, "the ECS credentials endpoint"));
}

/** An IMDSv2 session token: the `PUT` that every read of the instance's metadata carries. */
async function imdsToken(io: MetadataIo): Promise<string> {
  const response = await io.fetch(`${IMDS}/latest/api/token`, {
    method: "PUT",
    headers: { "x-aws-ec2-metadata-token-ttl-seconds": TOKEN_TTL_SECONDS },
  });
  if (!response.ok)
    throw refused(`the instance metadata service answered ${String(response.status)}`);
  return headerValueOf((await response.text()).trim(), "the IMDSv2 session token");
}

/** One read of the instance's metadata; a session token the service refuses (401) is asked for once more. */
async function imdsRead(
  io: MetadataIo,
  path: string,
  session: { token?: string },
): Promise<Response> {
  const read = async (token: string): Promise<Response> =>
    await io.fetch(`${IMDS}${path}`, { headers: { "x-aws-ec2-metadata-token": token } });
  session.token ??= await imdsToken(io);
  const response = await read(session.token);
  if (response.status !== 401) return response;
  session.token = await imdsToken(io);
  return await read(session.token);
}

/** EC2: the instance profile's role (the first line the service lists), and its credentials. */
export async function instanceCredentials(io: MetadataIo): Promise<AwsTemporaryCredentials> {
  const roles = "/latest/meta-data/iam/security-credentials/";
  const session: { token?: string } = {};
  const list = await imdsRead(io, roles, session);
  if (!list.ok)
    throw refused(`the instance metadata service listed no role (${String(list.status)})`);
  const role = firstLineOf(await list.text(), Number.POSITIVE_INFINITY).trim();
  if (role === "") throw refused("the instance has no role");
  const answer = await imdsRead(io, `${roles}${encodeURIComponent(role)}`, session);
  return credentialsOfJson(await jsonOf(answer, "the instance metadata service"));
}
