import { createHash, createHmac } from "node:crypto";

/**
 * The canonical pieces of an AWS Signature Version 4 request (#1618), with no SDK: the URI and query
 * encodings, the canonical headers and the hashes. Pure functions of their input; `aws-sigv4.ts` signs.
 */

/** An RFC 3986 encoding: what `encodeURIComponent` leaves is only the unreserved set once `!'()*` are encoded too. */
export const uriEncode = (text: string): string =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

export const sha256Hex = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac("sha256", key).update(data).digest();

/** A path segment as the server reads it: decoded, or as it is when it is no valid escape. */
function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** `.` and `..` segments resolved and empty ones dropped (the canonical path of every service but S3). */
function normalized(segments: readonly string[]): string[] {
  const kept: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") kept.pop();
    else kept.push(segment);
  }
  return kept;
}

/**
 * The canonical URI of `path` as it is on the wire: S3 reads each segment once (decoded, then encoded);
 * every other service encodes the wire segments again — the double encoding of the specification — after
 * resolving dot segments. A trailing slash is kept.
 */
export function canonicalPathOf(path: string, service: string): string {
  // an empty path has no segment: its canonical path is the root, as "/"'s is
  const segments = path.split("/").slice(1);
  if (service === "s3")
    return `/${segments.map((segment) => uriEncode(decoded(segment))).join("/")}`;
  const kept = normalized(segments);
  const trailing = kept.length > 0 && path.endsWith("/") ? "/" : "";
  return `/${kept.map(uriEncode).join("/")}${trailing}`;
}

/** Two texts in the order of their UTF-16 code units: the byte order of their ASCII, what AWS sorts by. */
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** What a query is given as: names to a value or to several. */
export type QueryParameters = Readonly<Record<string, string | readonly string[]>>;

/** The canonical query: each name and value encoded, sorted by name and then by value. */
export function canonicalQueryOf(query: QueryParameters | undefined): string {
  const pairs = Object.entries(query ?? {}).flatMap(([name, value]) =>
    (typeof value === "string" ? [value] : value).map(
      (one) => [uriEncode(name), uriEncode(one)] as const,
    ),
  );
  return pairs
    .sort(([nameA, valueA], [nameB, valueB]) => compare(nameA, nameB) || compare(valueA, valueB))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

/** Headers a signature never covers: they change between the signer and the server. */
const UNSIGNABLE = new Set([
  "authorization",
  "cache-control",
  "connection",
  "expect",
  "from",
  "keep-alive",
  "max-forwards",
  "pragma",
  "referer",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
  "x-amzn-trace-id",
]);

/**
 * A header's value as it is signed: the HTTP whitespace at its ends dropped — what `fetch` drops before it sends
 * the value — and each inner run of spaces and tabs made one space. Only those: a no-break space or another
 * Unicode space goes on the wire as it is, so it is signed as it is.
 */
const canonicalValueOf = (value: string): string =>
  value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "").replace(/[\t ]+/g, " ");

/**
 * The headers that are signed, lowercased and trimmed with inner runs of spaces made one, sorted by name. Names
 * that differ only in case are one header, their values joined by commas in the order given, as the
 * specification joins a header's repeated values.
 */
export function signedHeadersOf(
  headers: Readonly<Record<string, string>>,
): readonly (readonly [string, string])[] {
  const merged = new Map<string, string[]>();
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (UNSIGNABLE.has(lower)) continue;
    const values = merged.get(lower) ?? [];
    values.push(canonicalValueOf(value));
    merged.set(lower, values);
  }
  return [...merged]
    .map(([name, values]) => [name, values.join(",")] as const)
    .sort(([a], [b]) => compare(a, b));
}

/** The body as it is hashed: a text as its UTF-8 bytes, none as empty. */
export const bodyHashOf = (body: string | Uint8Array | undefined): string => sha256Hex(body ?? "");
