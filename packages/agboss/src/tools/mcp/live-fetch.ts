import { secretsIn } from "../../cloud/live-headers.js";
import { keptKeysOf, renewedOnce } from "../../cloud/renewed-request.js";
import { McpError } from "../../core/error-families/remote-errors.js";
import { StepLocal } from "../../core/step-local.js";
import { SecretUnavailableError } from "../../environments/secret-runtime.js";
import { isRecord, parsedJson } from "../../models/calls/event-stream.js";
import { answered, type AnsweredRequest } from "../../models/secret-refusals.js";
import type { OutboundHttpRequest } from "../../mesh/outbound-http.js";
import { isCallToAGBoss, judgedAnswer, preparedApart } from "../../mesh/remote-answer-watch.js";
import { mergedHeaders } from "./resolve.js";
import { McpSessionLost } from "./session-lost.js";
import { signedFetch } from "./signed-fetch.js";

/**
 * The fetch of an MCP HTTP server (#1619): the declared headers with what their secrets hold at the request, and a request the
 * server's authentication refused sent once more with a renewed secret (`renewedOnce`) — a tool's call only to a server known to
 * deduplicate it. An open stream keeps the headers it was opened with; the next request of its session, and a stream opened again,
 * carry the new ones.
 */

/** The mesh's header of a request; `undefined`: it is not signed. */
type MeshHeader = (request: OutboundHttpRequest) => string | undefined;

/** The end of the call a request belongs to: the step's own, so nothing that call starts elsewhere ends with it. */
const calls = new StepLocal<AbortSignal>();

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

/**
 * Whether a refused request may be sent again: one that calls no tool, which only reads; a call only when it is named and goes,
 * signed, to an AGBoss application, which tells the repeat by the name. Any other server may have run it, and may run it twice.
 */
const mayRepeatMcp = (body: unknown, isSigned: () => boolean): boolean => {
  const made = toolCallsIn(body);
  return made.length === 0 || (isCallToAGBoss() && made.every(isNamed) && isSigned());
};

/** A repeat of a call that could not be signed any more: it was not sent, and the refusal of the first request is the answer. */
class UnsignedRepeat extends Error {
  // Stryker disable next-line StringLiteral: equivalent: private class matched by instanceof only
  override name = "UnsignedRepeat";
}

/** What signs a request; the repeat of a call leaves signed or not at all, for the step may have ended since it was allowed. */
const signerFor =
  (sign: MeshHeader | undefined, mustSign: boolean): MeshHeader =>
  (request) => {
    const header = sign?.(request);
    if (mustSign && header === undefined) throw new UnsignedRepeat();
    return header;
  };

/** The declared headers now; a secret the store could not renew after a refusal: the server cannot be reached with it. */
function declaredNow(server: { readonly headers: Readonly<Record<string, string>> }) {
  try {
    return server.headers;
  } catch (cause) {
    if (cause instanceof SecretUnavailableError) throw new McpError.Unavailable({ cause });
    throw cause;
  }
}

const HTTP_NOT_FOUND = 404;

/** The header a request names its session by. */
const SESSION_HEADER = "mcp-session-id";

/** What an HTTP server's transport sends with; `dynamic` is its class's `getHeaders()`, over the declared headers. */
export const mcpFetchOf =
  (
    server: { readonly headers: Readonly<Record<string, string>> },
    dynamic: () => Promise<Record<string, string>>,
    meshHeader: MeshHeader | undefined,
  ): typeof fetch =>
  async (input, init) => {
    const signals = [calls.getStore(), init?.signal].filter((one) => one instanceof AbortSignal);
    const headersNow = async (refused: AnsweredRequest | undefined) => {
      const fresh = await dynamic();
      const declared = declaredNow(server);
      const own = Object.fromEntries(new Headers(init?.headers));
      const headers = mergedHeaders(declared, fresh, own, keptKeysOf(refused));
      return { headers, sent: secretsIn(declared) };
    };
    const isCall = toolCallsIn(init?.body).length > 0;
    const url = input instanceof Request ? input.url : String(input);
    const isSigned = () =>
      meshHeader?.({
        url,
        // Stryker disable next-line OptionalChaining: equivalent: mayRepeatMcp only calls isSigned when toolCallsIn(init?.body) is non-empty, so init is defined
        method: init?.method ?? "GET",
        // Stryker disable next-line OptionalChaining: equivalent: mayRepeatMcp only calls isSigned when toolCallsIn(init?.body) is non-empty, so init is defined
        body: init?.body,
      }) !== undefined;
    const response = await renewedOnce(
      async (refused) => {
        const { headers, sent } = await preparedApart(() => headersNow(refused));
        const prepare = () => Promise.resolve();
        const request = { binding: "mcp", body: init?.body, prepare, isOwnFetch: true } as const;
        // each request judged by itself: a 401 proves nothing, so a repeat's refusal never speaks for the first one
        const sign = signerFor(meshHeader, refused !== undefined && isCall);
        const send = () =>
          judgedAnswer(request, () => signedFetch(fetch, input, init, headers, sign));
        return () => answered(send, { ...init, headers }, sent);
      },
      AbortSignal.any(signals),
      {
        // the notice that the call was cancelled goes after its end
        endsWithCall: () => isCall,
        isUnsent: (error) => error instanceof UnsignedRepeat,
        mayRepeat: () => mayRepeatMcp(init?.body, isSigned),
      },
    );
    // #1609: a 404 to a request of a session: the server dropped it (MCP, Streamable HTTP), or it is another caller's
    if (!isCall || response.status !== HTTP_NOT_FOUND) return response;
    if (!new Headers(init?.headers).has(SESSION_HEADER)) return response;
    const answer = await response.text().catch(() => "");
    throw new McpSessionLost(answer, mayRepeatMcp(init?.body, isSigned));
  };
