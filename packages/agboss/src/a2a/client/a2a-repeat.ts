import { meshHttpHeaderOf, type OutboundHttpRequest } from "../../mesh/outbound-http.js";
import { isCallToAGBoss, isInWatchedCall } from "../../mesh/remote-answer-watch.js";
import { isRecord, parsedJson } from "../../models/calls/event-stream.js";

/** The JSON-RPC methods that read, and the cancel, which asks for the same again. */
const SAFE_METHODS = new Set([
  "CancelTask",
  "GetExtendedAgentCard",
  "GetTask",
  "ListTasks",
  "SubscribeToTask",
]);
/** The same over HTTP+JSON, where they are no `GET`. */
const SAFE_PATH = /\/tasks\/[^/]+:(?:cancel|subscribe)$/u;

/** Whether a request is known to do nothing a second time; what is not known may do work. */
function isSafe({ url, method, body }: OutboundHttpRequest): boolean {
  if (method.toUpperCase() === "GET") return true;
  const message = typeof body === "string" ? parsedJson(body) : undefined;
  if (isRecord(message) && "method" in message)
    return typeof message.method === "string" && SAFE_METHODS.has(message.method);
  // the address is the card's: with a query or a fragment in it the path says nothing of the request
  const { pathname, search, hash } = new URL(url);
  return SAFE_PATH.test(pathname) && search === "" && hash === "";
}

/**
 * Whether a request leaves only signed (#1619): one that may do work, in a call whose resends rest on the signature (`callPeerOf`).
 * The agent would know no repeat of an unsigned one.
 */
export const isSignedOnly = (request: OutboundHttpRequest): boolean =>
  isCallToAGBoss() && !isSafe(request);

/**
 * Whether a request the agent refused with a `401` may go out again with a renewed secret (#1619). A `401` does not prove that
 * nothing ran (`remote-answer.ts`). What is sent in a call that hands over a message is a message, whatever its address looks
 * like: it goes again only to an agent that deduplicates it (`callPeerOf`), and only signed, as the agent knows the caller by the
 * signature. Any other request goes again when it is known to be safe.
 */
export const mayRepeatA2A = (
  request: OutboundHttpRequest,
  audience: string | undefined,
): boolean =>
  isInWatchedCall()
    ? isCallToAGBoss() && meshHttpHeaderOf(audience, request) !== undefined
    : isSafe(request);
