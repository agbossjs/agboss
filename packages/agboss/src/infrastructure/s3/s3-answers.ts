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
/** What an answer that knows no such key, or a signature of another secret, says: a rotated key deleted at once. */
const UNKNOWN_KEYS = /<Code>(?:InvalidAccessKeyId|SignatureDoesNotMatch)<\/Code>/;
const HTTP_UNAUTHORIZED = 401;
const REFUSED_STATUSES = new Set([400, HTTP_UNAUTHORIZED, 403]);

const saysOf = (answer: S3Answer, codes: RegExp): boolean =>
  REFUSED_STATUSES.has(answer.status) && codes.test(Buffer.from(answer.body).toString("utf8"));

/**
 * Whether an answer refuses the keys as expired: its status, then its error code, which the service gives before anything of the
 * request ran — so it may go once more. A `401` without it may be a proxy's, given after the service did the work.
 */
export const isExpiredKeys = (answer: S3Answer): boolean => saysOf(answer, EXPIRED_KEYS);

/** Whether an answer refuses the keys at all: as expired, with any `401`, or as a key or a signature the service does not know. */
export const isRefusedKeys = (answer: S3Answer): boolean =>
  answer.status === HTTP_UNAUTHORIZED || isExpiredKeys(answer) || saysOf(answer, UNKNOWN_KEYS);

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
};

/** The character an entity names: one of XML's five, or one by its number (`&#39;`, `&#x27;`). */
function characterOf(entity: string): string | undefined {
  const number = /^#(?:x([\da-f]+)|(\d+))$/i.exec(entity);
  if (number === null) return NAMED_ENTITIES[entity];
  const [, hex, decimal] = number;
  const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
  return code <= 0x10ffff ? String.fromCodePoint(code) : undefined;
}

/** An XML text with its entities read; `undefined` when one of them names no character. */
function unescaped(text: string): string | undefined {
  // what stands before each `&`, then the entity and the text after it
  const [
    // Stryker disable next-line StringLiteral: split("&") always returns at least one element
    start = "",
    ...rest
  ] = text.split("&");
  let read = start;
  for (const piece of rest) {
    const end = piece.indexOf(";");
    const character = characterOf(piece.slice(0, Math.max(end, 0)));
    if (character === undefined) return undefined;
    read += character + piece.slice(end + 1);
  }
  return read;
}

/** One page of a listing: its keys, and the token of the next page; none: it is the last. */
export interface S3ListingPage {
  readonly keys: readonly string[];
  readonly next: string | undefined;
}

/** A `ListObjectsV2` answer from its root element to its end. */
const LISTING = /<ListBucketResult[\s>][^]*<\/ListBucketResult>/;

/**
 * The page a `ListObjectsV2` answer holds of the keys under `prefix`. One that is no listing (a proxy's page), was cut,
 * holds a key that cannot be read or is not under the prefix, does not say whether it is whole, or says it is not and
 * names no next page is a failure: read as the last page, or its keys skipped, it would hide files.
 */
export function listingPageOf(answer: S3Answer, prefix: string): S3ListingPage {
  if (!answer.ok) throw new S3RequestError({ operation: "LIST", status: answer.status });
  const page = pageOf(
    LISTING.exec(Buffer.from(answer.body).toString("utf8"))?.[0] ??
      // Stryker disable next-line StringLiteral: match[0] is always defined when exec matches and pageOf treats non-matching text identically
      "",
  );
  if (page?.keys.every((key) => key.startsWith(prefix)) !== true)
    throw new S3RequestError({
      operation: "LIST",
      status: answer.status,
      problem:
        page === undefined
          ? "the answer is not a whole listing"
          : "the answer lists a key that is not under the prefix asked for",
    });
  return page;
}

/** The page of a listing's XML; `undefined` when it cannot be read whole. */
function pageOf(xml: string): S3ListingPage | undefined {
  const keys = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)]
    .map((match) =>
      unescaped(
        match[1] ??
          // Stryker disable next-line StringLiteral: regex group 1 is always captured on every match
          "",
      ),
    )
    .filter((key) => key !== undefined);
  if (keys.length !== [...xml.matchAll(/<Contents[\s>]/g)].length) return undefined;
  if (xml.includes("<IsTruncated>false</IsTruncated>")) return { keys, next: undefined };
  const next = unescaped(
    /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "",
  );
  return xml.includes("<IsTruncated>true</IsTruncated>") && next !== undefined && next !== ""
    ? { keys, next }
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
