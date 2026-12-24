import { AsyncLocalStorage } from "node:async_hooks";
import { secretsIn } from "../../cloud/live-headers.js";
import { keptKeysOf, renewedOnce } from "../../cloud/renewed-request.js";
import { McpError } from "../../core/error-families/remote-errors.js";
import { SecretUnavailableError } from "../../environments/secret-runtime.js";
import { isRecord, parsedJson } from "../../models/calls/event-stream.js";
import { answered, type AnsweredRequest } from "../../models/secret-refusals.js";
import type { OutboundHttpRequest } from "../../mesh/outbound-http.js";
import { judgedAnswer, preparedApart } from "../../mesh/remote-answer-watch.js";
import { mergedHeaders } from "./resolve.js";
import { signedFetch } from "./signed-fetch.js";

/**
 * The fetch of an MCP HTTP server (#1619): the declared headers with what their secrets hold at the request, and a request the
 * server's authentication refused sent once more with a renewed secret (`renewedOnce`) — a tool's call only with an idempotency
 * key. An open stream keeps the headers it was
 * opened with; the next request of its session, and a stream opened again, carry the new ones.
 */

const calls = new AsyncLocalStorage<AbortSignal>();

/**
 * Runs one call of a tool: the SDK gives its requests no signal of the call, so once `call` ends — answered, timed out, given up —
 * its request is not sent, nor sent again.
 */
export async function inCall<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
  const ended = new AbortController();
  try {
    return await calls.run(AbortSignal.any([signal, ended.signal]), call);
  } finally {
    ended.abort();
  }
}

/** The calls of tools (`tools/call`) a body holds, alone or in a batch: the messages that may do work, and whose caller waits. */
function toolCallsIn(body: unknown): readonly unknown[] {
  const parsed: unknown = typeof body === "string" ? parsedJson(body) : undefined;
  const messages: readonly unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  return messages.filter((one) => isRecord(one) && one.method === "tools/call");
}

/** Whether a call names itself (`_meta.callId`), so that a server can tell its repeat: one made in an execution does. */
function isNamed(call: unknown): boolean {
  const params = isRecord(call) ? call.params : undefined;
  const meta = isRecord(params) ? params._meta : undefined;
  return isRecord(meta) && typeof meta.callId === "string";
}

/** The error of a refused call that has no idempotency key, in its message or its headers: a server that ran it could not tell the repeat. */
function keylessRefusal(refused: AnsweredRequest): Error | undefined {
  if (toolCallsIn(refused.init?.body).every(isNamed)) return undefined;
  if (Object.keys(keptKeysOf(refused)).length > 0) return undefined;
  return new McpError.Unavailable({
    message:
      "the MCP server answered 401, and the call is not sent again: it has no idempotency key (it was made outside an execution), so a server that ran it could not tell the repeat",
  });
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
    const headersNow = async (refused: AnsweredRequest | undefined) => {
      const fresh = await dynamic();
      const declared = declaredNow(server);
      const own = Object.fromEntries(new Headers(init?.headers));
      const headers = mergedHeaders(declared, fresh, own, keptKeysOf(refused));
      return { headers, sent: secretsIn(declared) };
    };
    return renewedOnce(
      async (refused) => {
        const { headers, sent } = await preparedApart(() => headersNow(refused));
        const prepare = () => Promise.resolve();
        const request = { binding: "mcp", body: init?.body, prepare, isOwnFetch: true } as const;
        // each request judged by itself: a 401 proves nothing, so a repeat's refusal never speaks for the first one
        const send = () =>
          judgedAnswer(request, () => signedFetch(fetch, input, init, headers, meshHeader));
        return () => answered(send, { ...init, headers }, sent);
      },
      AbortSignal.any(signals),
      {
        // the notice that the call was cancelled goes after its end
        endsWithCall: () => toolCallsIn(init?.body).length > 0,
        onceBecause: keylessRefusal,
      },
    );
  };
