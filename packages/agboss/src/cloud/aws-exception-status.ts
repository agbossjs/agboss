/**
 * What an AWS exception type means as an HTTP status (#1618): the `x-amzn-ErrorType` of an answer, or the
 * `:exception-type` of an event stream's frame, which carries no status of its own. What decides a retry, a
 * fallback and the breaker reads the status, so a throttle is a 429 and an unknown type the server's (500).
 */

/** The HTTP status of each exception type, lowercase and without a `Exception` suffix; an unknown type is the server's (500). */
const STATUS: ReadonlyMap<string, number> = new Map([
  ["validation", 400],
  ["accessdenied", 403],
  ["expiredtoken", 403],
  ["unrecognizedclient", 403],
  ["invalidsignature", 403],
  ["resourcenotfound", 404],
  ["modeltimeout", 408],
  ["throttling", 429],
  ["modelnotready", 429],
  ["servicequotaexceeded", 429],
  ["toomanyrequests", 429],
  ["modelerror", 424],
  // a model's own failure in a stream, as Bedrock answers it outside one
  ["modelstreamerror", 424],
  ["serviceunavailable", 503],
]);

/** The name of an exception as AWS writes it: `namespace#Name:http://…` and `Name` are one. */
const nameOf = (type: string): string => String(String(type.split(":", 1)).split("#").at(-1));

/** The exception type of an error answer: its `x-amzn-errortype`, else its JSON body's `__type`; none when it names none. */
export function exceptionTypeOf(headers: Headers, body: unknown): string | undefined {
  const header = headers.get("x-amzn-errortype");
  if (header !== null && header !== "") return nameOf(header);
  const type: unknown =
    typeof body === "object" && body !== null ? Reflect.get(body, "__type") : undefined;
  return typeof type === "string" ? nameOf(type) : undefined;
}

/** An exception type as a key of `STATUS`: `throttlingException` and `ThrottlingException:http://…` are one. */
const keyOf = (type: string): string =>
  // the name before a colon: a split of one part is that text
  String(type.split(":", 1))
    .replace(/exception$/i, "")
    .toLowerCase();

/** The status an exception type means. */
export const statusOfException = (type: string): number => STATUS.get(keyOf(type)) ?? 500;
