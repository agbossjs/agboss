import { StepLocal } from "../core/step-local.js";
import { subscribe } from "node:diagnostics_channel";

/**
 * Whether a request the platform's own `fetch` failed had left this process (#1843). The error does not
 * say it: a redirect followed inside `fetch`, a retrying dispatcher or an HTTP/2 connection that broke
 * sends a request again, and the `ECONNREFUSED` of the last try hides the one before, which may have been
 * carried out. So the requests are watched as Node reports them (its `undici:*` diagnostics channels), and
 * the proof is one request, made in this call, that failed with the very error `fetch` fails with, the
 * error of a connection that could not be made. A second request, or another error, is a try more: the
 * one between them may have been sent, unseen (a pool makes a queued request in another call's context).
 *
 * That the request was not reported as written is no proof by itself: a `fetch` that lacks a channel, or
 * renamed it, is silent about what it sent. So silence counts only of a `fetch` known to speak: requests
 * of the same class have been reported as written before, on every channel listened to.
 */

/** What says that a request was written: its headers, right before they are; its body, once it was. */
const WRITTEN = ["undici:client:sendHeaders", "undici:request:bodySent"] as const;

/** The requests of one `fetch`. */
interface Trace {
  readonly made: object[];
  hasLeft: boolean;
}

const traces = new StepLocal<Trace>();
/** Every request made, with its trace if it has one: it may be written later, in its connection's context. */
const requests = new WeakMap<object, Trace | undefined>();
/** The channels that reported a request as written, by the request's class: one per copy of undici. */
const heard = new WeakMap<object, Set<string>>();

/** What a request failed with. */
const failures = new WeakMap<object, unknown>();
/** The errors of connections that could not be made. */
const connectErrors = new WeakSet();

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** `WeakMap.has` / `WeakSet.has` accept any value and return `false` for non-objects (incl. `undefined`). */
const isKnown = (set: WeakMap<object, unknown> | WeakSet<object>, key: unknown): key is object =>
  set.has(key as object);

/** The object `of` has as its `field`. */
const objectOf = (of: unknown, field: "request" | "error" | "cause"): object | undefined => {
  const value: unknown = isObject(of) ? Reflect.get(of, field) : undefined;
  return isObject(value) ? value : undefined;
};

const onMade = (message: unknown): void => {
  const trace = traces.getStore();
  const request = objectOf(message, "request");
  if (request !== undefined) {
    requests.set(request, trace);
    trace?.made.push(request);
  } else if (trace !== undefined) {
    trace.hasLeft = true; // a request that cannot be followed may have left
  }
};

const onWritten =
  (channel: string) =>
  (message: unknown): void => {
    const request = objectOf(message, "request");
    if (!isKnown(requests, request)) return;
    const channels = heard.get(request.constructor) ?? new Set<string>();
    heard.set(request.constructor, channels.add(channel));
    const trace = requests.get(request);
    if (trace !== undefined) trace.hasLeft = true;
  };

const onFailed = (message: unknown): void => {
  const request = objectOf(message, "request");
  if (request !== undefined) failures.set(request, objectOf(message, "error"));
};

const onConnectError = (message: unknown): void => {
  const error = objectOf(message, "error");
  if (error !== undefined) connectErrors.add(error);
};

let isWatching = false;

/**
 * Watches the requests of this process from now on. Called when a client is made too, so that what it
 * reads first (a card, a handshake) already shows that this `fetch` reports what it writes.
 */
export function watchRequests(): void {
  if (isWatching) return;
  isWatching = true;
  subscribe("undici:request:create", onMade);
  subscribe("undici:request:error", onFailed);
  subscribe("undici:client:connectError", onConnectError);
  for (const channel of WRITTEN) subscribe(channel, onWritten(channel));
}

/** Whether a `fetch` that failed with `error` sent nothing: its one request found no connection, and says so. */
function isUnsent({ made, hasLeft }: Trace, error: unknown): boolean {
  const [request] = made;
  if (hasLeft || request === undefined || made.length > 1) return false;
  if (heard.get(request.constructor)?.size !== WRITTEN.length) return false;
  // `fetch` wraps what its request failed with: the `cause` of its TypeError
  const failure = objectOf(error, "cause");
  return isKnown(connectErrors, failure) && failures.get(request) === failure;
}

/**
 * Runs one `fetch`; when it fails, `unsent` is called if nothing of it certainly left this process. A
 * `fetch` that is not Node's own reports nothing, and one not heard yet may be silent: neither proves it.
 */
export async function tracedFetch<T>(send: () => Promise<T>, unsent: () => void): Promise<T> {
  watchRequests();
  const trace: Trace = { made: [], hasLeft: false };
  try {
    return await traces.run(trace, send);
  } catch (error) {
    if (isUnsent(trace, error)) unsent();
    throw error;
  }
}
