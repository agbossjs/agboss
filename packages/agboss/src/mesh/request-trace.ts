import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";

/**
 * Whether a request the platform's own `fetch` failed had left this process (#1843). The error does not
 * say it: a redirect followed inside `fetch`, a retrying dispatcher or an HTTP/2 connection that broke
 * sends a request again, and the `ECONNREFUSED` of the last try hides the one before, which may have been
 * carried out. So the requests are watched as Node reports them (its `undici:*` diagnostics channels):
 * made in this call, and none of them ever written to a connection.
 */

/** The requests of one `fetch`. */
interface Trace {
  made: number;
  hasLeft: boolean;
}

const traces = new AsyncLocalStorage<Trace>();
/** The trace a request belongs to: it may be written later, in the context of its connection. */
const traceOf = new WeakMap<object, Trace>();

const requestOf = (message: unknown): object => {
  const { request } = message as { readonly request: object };
  return request;
};

const onMade = (message: unknown): void => {
  const trace = traces.getStore();
  if (trace === undefined) return;
  trace.made += 1;
  traceOf.set(requestOf(message), trace);
};

const onLeft = (message: unknown): void => {
  const trace = traceOf.get(requestOf(message));
  if (trace !== undefined) trace.hasLeft = true;
};

let isListening = false;

/** Listens from the first traced request on; for the life of the process, as `fetch` itself. */
function listen(): void {
  if (isListening) return;
  isListening = true;
  subscribe("undici:request:create", onMade);
  // published right before the headers are written; an older HTTP/2 client says only that the body was
  subscribe("undici:client:sendHeaders", onLeft);
  subscribe("undici:request:bodySent", onLeft);
}

/**
 * Runs one `fetch`; when it fails, `unsent` is called if nothing of it certainly left this process: it
 * made a request, and none was written. A `fetch` that is not Node's own reports nothing, so it never is.
 */
export async function tracedFetch<T>(send: () => Promise<T>, unsent: () => void): Promise<T> {
  listen();
  const trace: Trace = { made: 0, hasLeft: false };
  try {
    return await traces.run(trace, send);
  } catch (error) {
    if (trace.made > 0 && !trace.hasLeft) unsent();
    throw error;
  }
}
