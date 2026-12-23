import { bytesUpTo } from "../../cloud/bounded-body.js";
import type { ResolvedAwsAuth } from "../../cloud/aws-credentials.js";
import { StoreError, StoreErrorKind } from "../../core/error-families/store-errors.js";
import { lazyLoad, type Clock } from "../clock.js";
import type { S3Signer } from "./s3-auth.js";

/**
 * The few S3 calls a file store makes (#859), on plain `fetch` with Signature Version 4: `PUT` (only
 * when absent: `If-None-Match: *`), `GET`, `HEAD`, `DELETE` and `ListObjectsV2`, path-style on an
 * endpoint given (MinIO, a compatible store), virtual-hosted on AWS otherwise. A failure is
 * `S3RequestError` with its status, never the body (it may name the bucket's internals).
 */

/** Where the bucket is and who signs. */
export interface S3Location {
  readonly bucket: string;
  readonly region: string;
  /** An S3-compatible endpoint (`https://minio.internal:9000`); none: AWS. */
  readonly endpoint?: string | undefined;
  /** Who signs: keys held in secrets, or the role the workload runs as (#1400). */
  readonly auth: ResolvedAwsAuth;
}

/** An S3 call that did not succeed: its operation and HTTP status. */
export class S3RequestError extends Error {
  override name = "S3RequestError";

  readonly operation: string;
  readonly status: number;

  constructor(options: { readonly operation: string; readonly status: number }) {
    super(`S3 ${options.operation} failed: HTTP ${String(options.status)}`);
    this.operation = options.operation;
    this.status = options.status;
  }
}

/** Whether an error is an S3 call that did not succeed (the CLI reads it without the class, #726). */
export const isS3RequestError = (error: unknown): error is S3RequestError =>
  error instanceof S3RequestError;

/** What an answer that refuses expired keys says (it is read to this many bytes, never kept). */
const EXPIRED_KEYS = /<Code>(?:ExpiredToken|InvalidToken)<\/Code>/;
const REFUSAL_BYTES = 4096;
const REFUSED_STATUSES = new Set([400, 401, 403]);

/** `&amp;` and its kin back to text (keys in a listing are XML). */
const unescaped = (text: string): string =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

export class S3Client {
  #signer: Promise<S3Signer> | undefined;

  constructor(
    private readonly location: S3Location,
    private readonly clock: Clock,
    private readonly fetcher: typeof fetch,
    private readonly environment: NodeJS.ProcessEnv = process.env,
  ) {}

  /** The URL of a key (each segment as it is: the store's keys are URL-safe). */
  #urlOf(key: string, query: Readonly<Record<string, string>> = {}): URL {
    const { bucket, region, endpoint } = this.location;
    const base =
      endpoint === undefined
        ? `https://${bucket}.s3.${region}.amazonaws.com`
        : `${endpoint.replace(/\/+$/, "")}/${bucket}`;
    // the bucket itself (a listing) without a trailing slash, as path-style wants it
    const url = new URL(key === "" ? base : `${base}/${key}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return url;
  }

  /** The signer, loaded on the first request: the root import of the package loads no signer. */
  #signerOf(): Promise<S3Signer> {
    this.#signer ??= lazyLoad(import("./s3-auth.js")).then((module) =>
      module.s3SignerOf({
        auth: this.location.auth,
        region: this.location.region,
        environment: this.environment,
        fetch: this.fetcher,
        clock: this.clock,
      }),
    );
    return this.#signer;
  }

  /**
   * One request, signed now. Keys that the service refuses as expired (`ExpiredToken`) are not used again: they
   * are renewed and the request goes once more — for a role, never for keys held in secrets, which no renewal changes.
   */
  async #send(
    method: string,
    url: URL,
    more: { readonly headers?: Record<string, string>; readonly body?: Uint8Array } = {},
  ): Promise<Response> {
    const signer = await this.#signerOf();
    const first = await this.#attempt(signer, method, url, more);
    if (this.location.auth.kind !== "iam" || !(await isExpiredKeys(first.response)))
      return first.response;
    signer.rejected(first.accessKeyId);
    return (await this.#attempt(signer, method, url, more)).response;
  }

  async #attempt(
    signer: S3Signer,
    method: string,
    url: URL,
    more: { readonly headers?: Record<string, string>; readonly body?: Uint8Array },
  ): Promise<{ readonly response: Response; readonly accessKeyId: string }> {
    const signed = await signer
      .sign({ method, url, headers: more.headers ?? {}, body: more.body })
      .catch((cause: unknown) => {
        // the credential source's failure is the store's, in the store's family: no key in the message, the original its cause
        throw StoreError.of(StoreErrorKind.CredentialsUnavailable, {
          message: "S3 credentials unavailable: the credential source failed; no request was sent",
          cause,
        });
      });
    const response = await this.fetcher(url, {
      method,
      headers: { ...more.headers, ...signed.headers },
      ...(more.body === undefined ? {} : { body: Buffer.from(more.body) }),
    });
    return { response, accessKeyId: signed.accessKeyId };
  }

  /** Writes an object unless one is there: `false` when one was (`412`). */
  async putIfAbsent(
    key: string,
    body: Uint8Array,
    metadata: Readonly<Record<string, string>>,
  ): Promise<boolean> {
    const headers = Object.fromEntries(
      Object.entries(metadata).map(([name, value]) => [`x-amz-meta-${name}`, value]),
    );
    const response = await this.#send("PUT", this.#urlOf(key), {
      headers: { ...headers, "if-none-match": "*", "content-type": "application/octet-stream" },
      body,
    });
    if (response.status === 412) return false;
    if (!response.ok) throw new S3RequestError({ operation: "PUT", status: response.status });
    return true;
  }

  /** An object's bytes — its first `firstBytes` only, when given; `undefined` when there is none. */
  async get(key: string, firstBytes?: number): Promise<Uint8Array | undefined> {
    const range: Record<string, string> =
      firstBytes === undefined ? {} : { range: `bytes=0-${String(firstBytes - 1)}` };
    const response = await this.#send("GET", this.#urlOf(key), { headers: range });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new S3RequestError({ operation: "GET", status: response.status });
    return new Uint8Array(await response.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    const response = await this.#send("DELETE", this.#urlOf(key));
    if (!response.ok && response.status !== 404)
      throw new S3RequestError({ operation: "DELETE", status: response.status });
  }

  /** Every key under a prefix (after `startAfter`), page by page, in the store's (lexicographic) order. */
  async *keys(prefix: string, startAfter?: string): AsyncGenerator<string> {
    let token: string | undefined;
    do {
      const query = {
        "list-type": "2",
        prefix,
        ...(startAfter === undefined ? {} : { "start-after": startAfter }),
        ...(token === undefined ? {} : { "continuation-token": token }),
      };
      const response = await this.#send("GET", this.#urlOf("", query));
      if (!response.ok) throw new S3RequestError({ operation: "LIST", status: response.status });
      const xml = await response.text();
      for (const match of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) yield unescaped(match[1] ?? "");
      const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1];
      token =
        xml.includes("<IsTruncated>true</IsTruncated>") && next !== undefined
          ? unescaped(next)
          : undefined;
    } while (token !== undefined);
  }

  /** One fast round trip: a listing of at most one key. */
  async ping(): Promise<void> {
    const response = await this.#send(
      "GET",
      this.#urlOf("", { "list-type": "2", "max-keys": "1" }),
    );
    if (!response.ok) throw new S3RequestError({ operation: "LIST", status: response.status });
  }
}

/** Whether an answer refuses the keys as expired: its status, then its error code — read to a bound, never kept. */
async function isExpiredKeys(response: Response): Promise<boolean> {
  if (!REFUSED_STATUSES.has(response.status)) return false;
  const body = await bytesUpTo(response, REFUSAL_BYTES);
  return EXPIRED_KEYS.test(Buffer.from(body).toString("utf8"));
}
