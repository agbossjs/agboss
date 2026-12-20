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
  ["serviceunavailable", 503],
]);

/** An exception type as a key of `STATUS`: `throttlingException` and `ThrottlingException:http://…` are one. */
const keyOf = (type: string): string =>
  // Stryker disable next-line StringLiteral: equivalent: split always yields a first element; the fallback is for the type checker alone
  (type.split(":")[0] ?? "").replace(/exception$/i, "").toLowerCase();

/** The status an exception type means. */
export const statusOfException = (type: string): number => STATUS.get(keyOf(type)) ?? 500;
