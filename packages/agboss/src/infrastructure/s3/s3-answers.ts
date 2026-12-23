import { StoreError, StoreErrorKind } from "../../core/error-families/store-errors.js";

/**
 * What an S3 answer says (#859, #1400), read closed: a listing is whole, or says where it goes on, or it is a
 * failure; a delete that only hid the object is a failure too. An erasure reads both, and an answer it misread would
 * be a success with bytes left behind. No failure quotes a body: it may name the bucket's internals.
 */

/** An answer as the client keeps it: its body read, all of it when the call succeeded. */
export interface S3Answer {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

/** An S3 call that did not succeed: its operation and HTTP status. */
export class S3RequestError extends Error {
  override name = "S3RequestError";

  readonly operation: string;
  readonly status: number;

  constructor(options: {
    readonly operation: string;
    readonly status: number;
    /** What is wrong with an answer whose status alone does not say it. */
    readonly problem?: string;
  }) {
    const { operation, status, problem } = options;
    super(
      `S3 ${operation} failed: HTTP ${String(status)}${problem === undefined ? "" : ` (${problem})`}`,
    );
    this.operation = operation;
    this.status = status;
  }
}

/** Whether an error is an S3 call that did not succeed (the CLI reads it without the class, #726). */
export const isS3RequestError = (error: unknown): error is S3RequestError =>
  error instanceof S3RequestError;

/** What an answer that refuses expired keys says. */
const EXPIRED_KEYS = /<Code>(?:ExpiredToken|InvalidToken)<\/Code>/;
const REFUSED_STATUSES = new Set([400, 401, 403]);

/** Whether an answer refuses the keys as expired: its status, then its error code. */
export const isExpiredKeys = (answer: S3Answer): boolean =>
  REFUSED_STATUSES.has(answer.status) &&
  EXPIRED_KEYS.test(Buffer.from(answer.body).toString("utf8"));

/** `&amp;` and its kin back to text (keys in a listing are XML). */
const unescaped = (text: string): string =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/** One page of a listing: its keys, and the token of the next page; none: it is the last. */
export interface S3ListingPage {
  readonly keys: readonly string[];
  readonly next: string | undefined;
}

/** A `ListObjectsV2` answer from its root element to its end. */
const LISTING = /<ListBucketResult[\s>][^]*<\/ListBucketResult>/;

/**
 * The page a `ListObjectsV2` answer holds. One that is no listing (a proxy's page), was cut, does not say whether it
 * is whole, or says it is not and names no next page is a failure: read as the last page, it would hide the rest.
 */
export function listingPageOf(answer: S3Answer): S3ListingPage {
  if (!answer.ok) throw new S3RequestError({ operation: "LIST", status: answer.status });
  const page = pageOf(LISTING.exec(Buffer.from(answer.body).toString("utf8"))?.[0] ?? "");
  if (page === undefined)
    throw new S3RequestError({
      operation: "LIST",
      status: answer.status,
      problem: "the answer is not a whole listing",
    });
  return page;
}

/** The page of a listing's XML; `undefined` when it does not say that it is the last, nor what is next. */
function pageOf(xml: string): S3ListingPage | undefined {
  const keys = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((match) => unescaped(match[1] ?? ""));
  if (xml.includes("<IsTruncated>false</IsTruncated>")) return { keys, next: undefined };
  const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
  return xml.includes("<IsTruncated>true</IsTruncated>") && token !== undefined
    ? { keys, next: unescaped(token) }
    : undefined;
}

/** Refuses a `DELETE` that did not remove the object: S3 says so when it only put a marker over the versions it keeps. */
export function checkedDelete(answer: S3Answer): void {
  if (!answer.ok && answer.status !== 404)
    throw new S3RequestError({ operation: "DELETE", status: answer.status });
  if (answer.headers.get("x-amz-delete-marker")?.toLowerCase() === "true")
    throw StoreError.of(StoreErrorKind.ObjectStorage, {
      message:
        "S3 DELETE removed nothing: the bucket keeps versions (S3 Versioning), so the bytes stay as an old version — keep the files in a bucket that never had versioning on",
    });
}
