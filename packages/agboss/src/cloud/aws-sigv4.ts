import {
  bodyHashOf,
  canonicalPathOf,
  canonicalQueryOf,
  hmac,
  sha256Hex,
  signedHeadersOf,
  type QueryParameters,
} from "./aws-sigv4-canonical.js";

export type { QueryParameters } from "./aws-sigv4-canonical.js";

/**
 * AWS Signature Version 4 with no SDK (#1618): the headers that sign a request and the query string that
 * presigns a URL, from temporary or long-lived credentials. A pure function of its input and the date it is
 * given: the clock is the caller's. Checked against AWS's published test suite.
 */

const ALGORITHM = "AWS4-HMAC-SHA256";
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

/** The keys a request is signed with. */
export interface AwsTemporaryCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  /** When they expire, on the wall clock (epoch milliseconds); none for long-lived keys. */
  readonly expiresAt?: number | undefined;
}

/** A request as it goes on the wire: the pieces the signature covers. */
export interface AwsSignableRequest {
  readonly method: string;
  /** The host header's value: `host` or `host:port`. */
  readonly host: string;
  /** The path as sent (already percent-encoded where the caller encodes it). */
  readonly path: string;
  readonly query?: QueryParameters | undefined;
  /** The headers to sign besides `host`, `x-amz-date`, the content hash and the session token. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | Uint8Array | undefined;
  readonly service: string;
  readonly region: string;
  readonly now: Date;
  /** Sign `UNSIGNED-PAYLOAD` instead of the body's hash (S3, a streamed body). */
  readonly unsignedPayload?: boolean | undefined;
  /** Send the payload hash as `x-amz-content-sha256` (default true; S3 requires it). */
  readonly contentSha256Header?: boolean | undefined;
}

/** A URL to presign: the same pieces, valid for `expiresInSeconds`. */
export interface AwsPresignRequest extends Omit<
  AwsSignableRequest,
  "body" | "contentSha256Header"
> {
  readonly protocol?: string | undefined;
  readonly expiresInSeconds: number;
}

/** The compact ISO 8601 form AWS signs: `20150830T123600Z`. */
export const amzDateOf = (date: Date): string => date.toISOString().replace(/[-:]|\.\d{3}/g, "");

const scopeOf = (stamp: string, region: string, service: string): string =>
  `${stamp.slice(0, 8)}/${region}/${service}/aws4_request`;

function signingKeyOf(secret: string, stamp: string, region: string, service: string): Buffer {
  const dated = hmac(`AWS4${secret}`, stamp.slice(0, 8));
  return hmac(hmac(hmac(dated, region), service), "aws4_request");
}

/** The signature of a canonical request. */
function signatureOf(
  canonical: string,
  credentials: AwsTemporaryCredentials,
  stamp: string,
  where: { readonly region: string; readonly service: string },
): string {
  const scope = scopeOf(stamp, where.region, where.service);
  const toSign = [ALGORITHM, stamp, scope, sha256Hex(canonical)].join("\n");
  const key = signingKeyOf(credentials.secretAccessKey, stamp, where.region, where.service);
  return hmac(key, toSign).toString("hex");
}

function canonicalRequestOf(parts: {
  readonly request: Pick<AwsSignableRequest, "method" | "path" | "query" | "service">;
  readonly headers: readonly (readonly [string, string])[];
  readonly payload: string;
}): string {
  const { request, headers, payload } = parts;
  return [
    request.method.toUpperCase(),
    canonicalPathOf(request.path, request.service),
    canonicalQueryOf(request.query),
    ...headers.map(([name, value]) => `${name}:${value}`),
    "",
    headers.map(([name]) => name).join(";"),
    payload,
  ].join("\n");
}

/**
 * The headers that sign `request`: `x-amz-date`, `x-amz-content-sha256` (unless told not), the session
 * token when there is one, and `authorization`. The caller sends them with the headers it passed in,
 * and `host` as its transport sets it.
 */
export function signAwsRequest(
  request: AwsSignableRequest,
  credentials: AwsTemporaryCredentials,
): Readonly<Record<string, string>> {
  const stamp = amzDateOf(request.now);
  const payload = request.unsignedPayload === true ? UNSIGNED_PAYLOAD : bodyHashOf(request.body);
  const added: Record<string, string> = {
    "x-amz-date": stamp,
    ...(request.contentSha256Header === false ? {} : { "x-amz-content-sha256": payload }),
    ...(credentials.sessionToken === undefined
      ? {}
      : { "x-amz-security-token": credentials.sessionToken }),
  };
  const headers = signedHeadersOf({ host: request.host, ...request.headers, ...added });
  const scope = scopeOf(stamp, request.region, request.service);
  const signature = signatureOf(
    canonicalRequestOf({ request, headers, payload }),
    credentials,
    stamp,
    request,
  );
  const authorization = `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${headers
    .map(([name]) => name)
    .join(";")}, Signature=${signature}`;
  return { ...added, authorization };
}

/**
 * `request` as a URL that carries its own signature in its query (`X-Amz-Signature`): what a database's
 * IAM token and an S3 presigned URL are. `host` is signed, and the headers given, named in `X-Amz-SignedHeaders`.
 */
export function presignAwsUrl(
  request: AwsPresignRequest,
  credentials: AwsTemporaryCredentials,
): URL {
  const stamp = amzDateOf(request.now);
  const scope = scopeOf(stamp, request.region, request.service);
  // the headers signed are named in the query the signature covers
  const headers = signedHeadersOf({ host: request.host, ...request.headers });
  const query: Record<string, string | readonly string[]> = {
    ...request.query,
    "X-Amz-Algorithm": ALGORITHM,
    "X-Amz-Credential": `${credentials.accessKeyId}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(request.expiresInSeconds),
    "X-Amz-SignedHeaders": headers.map(([name]) => name).join(";"),
    ...(credentials.sessionToken === undefined
      ? {}
      : { "X-Amz-Security-Token": credentials.sessionToken }),
  };
  const payload = request.unsignedPayload === true ? UNSIGNED_PAYLOAD : bodyHashOf(undefined);
  const canonical = canonicalRequestOf({ request: { ...request, query }, headers, payload });
  const signature = signatureOf(canonical, credentials, stamp, request);
  const signed = `${canonicalQueryOf(query)}&X-Amz-Signature=${signature}`;
  return new URL(`${request.protocol ?? "https:"}//${request.host}${request.path}?${signed}`);
}
