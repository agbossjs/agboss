import { AsyncLocalStorage } from "node:async_hooks";
import { secretsIn } from "../../cloud/live-headers.js";
import { keptKeysOf, renewedOnce } from "../../cloud/renewed-request.js";
import { McpError } from "../../core/error-families/remote-errors.js";
import { SecretUnavailableError } from "../../environments/secret-runtime.js";
import { answered } from "../../models/secret-refusals.js";
import type { OutboundHttpRequest } from "../../mesh/outbound-http.js";
import { mergedHeaders } from "./resolve.js";
import { signedFetch } from "./signed-fetch.js";

/**
 * The fetch of an MCP HTTP server (#1619): the declared headers with what their secrets hold at the request, and a request the
 * server's authentication refused sent once more with a renewed secret (`renewedOnce`). An open stream keeps the headers it was
 * opened with; the next request of its session, and a stream opened again, carry the new ones.
 */

const calls = new AsyncLocalStorage<AbortSignal>();

/**
 * Runs one call of a tool: the SDK gives its requests no signal of the call, so once `call` ends — answered, timed out, given up —
 * its request is not sent again.
 */
export async function inCall<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
  const ended = new AbortController();
  try {
    return await calls.run(AbortSignal.any([signal, ended.signal]), call);
  } finally {
    ended.abort();
  }
}

/** The declared headers now; a secret the store could not renew after a refusal: the server cannot be reached with it. */
function declaredNow(server: { readonly headers: Readonly<Record<string, string>> }) {
  try {
    return server.headers;
  } catch (cause) {
    if (cause instanceof SecretUnavailableError) throw new McpError.Unavailable({ cause });
    throw cause;
  }
}

/** What an HTTP server's transport sends with; `dynamic` is its class's `getHeaders()`, over the declared headers. */
export const mcpFetchOf =
  (
    server: { readonly headers: Readonly<Record<string, string>> },
    dynamic: () => Promise<Record<string, string>>,
    meshHeader: ((request: OutboundHttpRequest) => string | undefined) | undefined,
  ): typeof fetch =>
  (input, init) => {
    const signals = [calls.getStore(), init?.signal].filter((one) => one instanceof AbortSignal);
    return renewedOnce(async (refused) => {
      const fresh = await dynamic();
      const declared = declaredNow(server);
      const headers = mergedHeaders(
        declared,
        fresh,
        Object.fromEntries(new Headers(init?.headers)),
        keptKeysOf(refused),
      );
      const send = () => signedFetch(fetch, input, init, headers, meshHeader);
      return () => answered(send, { ...init, headers }, secretsIn(declared));
    }, AbortSignal.any(signals));
  };
