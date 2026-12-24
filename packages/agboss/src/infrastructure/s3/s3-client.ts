import { bytesUpTo } from "../../cloud/bounded-body.js";
import type { ResolvedAwsAuth } from "../../cloud/aws-credentials.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { StoreError, StoreErrorKind } from "../../core/error-families/store-errors.js";
import { untilAborted } from "../../models/calls/per-attempt.js";
import type { Secret } from "../../environments/secret.js";
import type { Milliseconds } from "../../units/index.js";
import { lazyLoad, timeoutOn, type Clock } from "../clock.js";
import { StoreOutcomeSource } from "../store-call-timeout.js";
import {
  checkedDelete,
  listingPageOf,
  S3RequestError,
  type S3Answer,
  type S3ListingPage,
} from "./s3-answers.js";
import type { S3Signer } from "./s3-auth.js";

/**
 * The few S3 calls a file store makes (#859), on plain `fetch` with Signature Version 4: `PUT` (only
 * when absent: `If-None-Match: *`), `GET`, `HEAD`, `DELETE` and `ListObjectsV2`, path-style on an
 * endpoint given (MinIO, a compatible store), virtual-hosted on AWS otherwise. A failure is
 * `S3RequestError` with its status, never the body (it may name the bucket's internals). No redirect is followed: a
 * request carries a session token and a file's bytes, signed for one host.
 */

/** Where the bucket is and who signs. */
export interface S3Location {
  readonly bucket: string;
  readonly region: string;
  /** An S3-compatible endpoint (`https://minio.internal:9000`); none: AWS. */
  readonly endpoint?: string | undefined;
  /** Who signs: keys held in secrets, or the role the workload runs as (#1400). */
  readonly auth: ResolvedAwsAuth;
  /** The secrets the keys of `auth` are read from, when they are held in secrets: told when the service refuses them (#1619). */
  readonly secrets?: readonly Secret[] | undefined;
  /**
   * How long one request may take, its answer's body and the wait for the keys' renewal after a refusal included; none: as long
   * as its caller waits.
   */
  readonly commandTimeout?: Milliseconds | undefined;
}

/** What a request carries besides its method and URL. */
interface S3RequestParts {
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array;
}

/** How much of an answer that is no success is read: its error code. */
const REFUSAL_BYTES = 4096;

/** The credential source's failure is the store's, in the store's family: no key in the message, the original its cause. */
function credentialsUnavailable(cause: unknown): never {
  throw StoreError.of(StoreErrorKind.CredentialsUnavailable, {
    message: "S3 credentials unavailable: the credential source failed; no request was sent",
    cause,
  });
}

/**
 * Refuses an endpoint a request cannot go to as it is (#1400): one with a user or a password, which `fetch` refuses with
 * an error that quotes both, one with a query or a fragment, which would cut every key off, or one that is no HTTP URL.
 * The refusal does not show the value.
 */
function checkEndpoint(endpoint: string | undefined): void {
  if (endpoint === undefined) return;
  const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined;
  const isPlain =
    url !== undefined && /^https?:$/.test(url.protocol) && url.username + url.password === "";
  if (isPlain && !/[?#]/.test(endpoint)) return;
  throw new ConfigError.Option({
    message:
      "the S3 endpoint must be an http or https URL with no user, password, query or fragment (its value is not shown: it may hold a password)",
  });
}

export class S3Client {
  #signer: Promise<S3Signer> | undefined;

  constructor(
    private readonly location: S3Location,
    private readonly clock: Clock,
    private readonly fetcher: typeof fetch,
    private readonly environment: NodeJS.ProcessEnv = process.env,
  ) {
    checkEndpoint(location.endpoint);
  }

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
    // a space as `%20`, as it is signed: S3 does not read a `+` as one
    url.search = url.search.replaceAll("+", "%20");
    return url;
  }

  /** The signer, loaded on the first request (again after a failure): the root import of the package loads no signer. */
  #signerOf(): Promise<S3Signer> {
    this.#signer ??= lazyLoad(import("./s3-auth.js")).then((module) =>
      module.s3SignerOf({
        auth: this.location.auth,
        secrets: this.location.secrets ?? [],
        region: this.location.region,
        environment: this.environment,
        fetch: this.fetcher,
        clock: this.clock,
      }),
    );
    return this.#signer;
  }

  /**
   * One request, signed now. Keys that the service refuses as expired (`ExpiredToken`, `InvalidToken`) are not used again:
   * they are renewed and the request goes once more — for a role, and for keys held in secrets when the cloud store that
   * rotates them (#1619) has others. After any other answer, a `401` too, a timeout or a dropped connection it never does.
   */
  async #send(method: string, url: URL, more: S3RequestParts = {}): Promise<S3Answer> {
    // keys no header can carry are refused as the signer is made: the same failure, in the same family
    const signer = await this.#signerOf().catch((cause: unknown) => {
      this.#signer = undefined;
      return credentialsUnavailable(cause);
    });
    const first = await this.#attempt(signer, method, url, more);
    if (!first.isRenewed) return first.answer;
    return (await this.#attempt(signer, method, url, more, true)).answer;
  }

  /** One request and its answer, and whether the keys it was refused with are renewed (never asked of a repeat): all within the driver's `commandTimeout`. */
  async #attempt(
    signer: S3Signer,
    method: string,
    url: URL,
    more: S3RequestParts,
    isRepeat = false,
  ): Promise<{ readonly answer: S3Answer; readonly isRenewed: boolean }> {
    const signed = await signer
      .sign({ method, url, headers: more.headers ?? {}, body: more.body })
      .catch(credentialsUnavailable);
    const init: RequestInit = {
      method,
      headers: { ...more.headers, ...signed.headers },
      redirect: "manual",
      ...(more.body === undefined ? {} : { body: Buffer.from(more.body) }),
    };
    const timer = this.#limitOf(method);
    try {
      const answer = await answered(signer.fetchOf(signed), url, init, timer?.signal);
      const isRenewed = !isRepeat && (await signer.renewed(answer, signed, timer?.signal));
      return { answer, isRenewed };
    } finally {
      timer?.release();
    }
  }

  /** The driver's `commandTimeout` running from now, when it has one. */
  #limitOf(operation: string): ReturnType<typeof timeoutOn> | undefined {
    const { commandTimeout } = this.location;
    if (commandTimeout === undefined) return undefined;
    return timeoutOn(this.clock, commandTimeout, () =>
      StoreError.of(StoreErrorKind.CallTimeout, {
        store: "S3",
        operation,
        timeout: commandTimeout,
        source: StoreOutcomeSource.Command,
      }),
    );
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
    const answer = await this.#send("PUT", this.#urlOf(key), {
      headers: { ...headers, "if-none-match": "*", "content-type": "application/octet-stream" },
      body,
    });
    if (answer.status === 412) return false;
    if (!answer.ok) throw new S3RequestError({ operation: "PUT", status: answer.status });
    return true;
  }

  /** An object's bytes — its first `firstBytes` only, when given; `undefined` when there is none. */
  async get(key: string, firstBytes?: number): Promise<Uint8Array | undefined> {
    const range: Record<string, string> =
      firstBytes === undefined ? {} : { range: `bytes=0-${String(firstBytes - 1)}` };
    const answer = await this.#send("GET", this.#urlOf(key), { headers: range });
    if (answer.status === 404) return undefined;
    if (!answer.ok) throw new S3RequestError({ operation: "GET", status: answer.status });
    return answer.body;
  }

  /** Removes an object; one that is not there is no failure, one a versioned bucket only hid is. */
  async delete(key: string): Promise<void> {
    checkedDelete(await this.#send("DELETE", this.#urlOf(key)));
  }

  async #page(prefix: string, more: Readonly<Record<string, string>>): Promise<S3ListingPage> {
    const query = { "list-type": "2", ...(prefix === "" ? {} : { prefix }), ...more };
    return listingPageOf(await this.#send("GET", this.#urlOf("", query)), prefix);
  }

  /** Every key under a prefix (after `startAfter`), page by page, in the store's (lexicographic) order. */
  async *keys(prefix: string, startAfter?: string): AsyncGenerator<string> {
    let token: string | undefined;
    do {
      const page = await this.#page(prefix, {
        ...(startAfter === undefined ? {} : { "start-after": startAfter }),
        ...(token === undefined ? {} : { "continuation-token": token }),
      });
      yield* page.keys;
      // a page that names itself as the next one would be asked for without end
      if (page.next !== undefined && page.next === token)
        throw new S3RequestError({
          operation: "LIST",
          status: 200,
          problem: "the answer names its own page as the next",
        });
      token = page.next;
    } while (token !== undefined);
  }

  /** One fast round trip: a listing of at most one key. */
  async ping(): Promise<void> {
    await this.#page("", { "max-keys": "1" });
  }
}

/** The answer to a signed request, its body read, before `signal` aborts. */
async function answered(
  fetcher: typeof fetch,
  url: URL,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<S3Answer> {
  if (signal === undefined) return await answerOf(fetcher(url, init));
  return await untilAborted(answerOf(fetcher(url, { ...init, signal })), signal);
}

/** An answer with its body read: the whole of a success, of a refusal only its start. */
async function answerOf(sent: Promise<Response>): Promise<S3Answer> {
  const response = await sent;
  const { status, ok, headers } = response;
  const body = ok
    ? new Uint8Array(await response.arrayBuffer())
    : await bytesUpTo(response, REFUSAL_BYTES);
  return { status, ok, headers, body };
}
