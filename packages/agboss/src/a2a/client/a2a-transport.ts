import { A2AError } from "../../core/error-families/remote-errors.js";
import { A2AOriginSite } from "./a2a-guard-errors.js";
import { observeEcho, type EchoWatch } from "./a2a-echo.js";
import { originRefusalOf, type OriginPolicy } from "./a2a-origins.js";
import { isSignedOnly, mayRepeatA2A } from "./a2a-repeat.js";
import { isJsonRpcBody, judgedAnswer } from "../../mesh/remote-answer-watch.js";
import { MESH_HTTP_HEADER } from "../../mesh/mesh-http.js";
import { meshHttpHeaderOf, type OutboundHttpRequest } from "../../mesh/outbound-http.js";
import { isRecord } from "../../models/calls/event-stream.js";
import { secretsIn } from "../../cloud/live-headers.js";
import { keptKeysOf, renewedOnce, type ReadyRequest } from "../../cloud/renewed-request.js";
import { answered, sentHeadersOf, type AnsweredRequest } from "../../models/secret-refusals.js";

/**
 * The client's wire (#809): the official SDK's `Client` over the agent's card, every request
 * through one fetch — the client's origins only, its headers, no redirect followed off them — and
 * what goes wrong said by status only (`a2a-wire-errors.ts` reads it into codes).
 */

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_REDIRECTS = 300;
const HTTP_NOT_REDIRECTS = 400;
const MAX_REDIRECTS = 3;
const UNSIGNED = "it leaves only signed, and it could not be signed";

/** A request that never got an answer (a refused connection, a reset, DNS): the fetcher's error. */
export class A2ANetworkError extends Error {
  override name = "A2ANetworkError";
  constructor(cause: unknown) {
    super("the A2A request got no answer (network)", { cause });
  }
}

/**
 * A request that was never sent (#809): what had to come first failed — the client's own
 * `getHeaders()`, what the mesh signs. Certainly nothing reached the agent.
 */
export class A2ANotSentError extends Error {
  override name = "A2ANotSentError";
  constructor(cause: unknown) {
    super("the A2A request was not sent: what it needed first failed", { cause });
  }
}

/** An HTTP answer that is no A2A error answer: its status only, its body never read into text. */
export class HttpStatusError extends Error {
  constructor(readonly httpStatus: number) {
    super(`HTTP ${String(httpStatus)}`);
  }
}

/** A failed response's JSON body, `undefined` when it has none. */
const bodyOf = (response: Response): Promise<unknown> =>
  response
    .clone()
    .json()
    .catch(() => undefined);

/** A request's body as text: itself when it is a string, nothing for bytes, a form or a stream. */
export const bodyTextOf = (body: unknown): string | undefined =>
  typeof body === "string" ? body : undefined;

/**
 * Whether a failed response's body is an A2A error the request's binding reads itself: a JSON-RPC
 * error (`{ jsonrpc, error }`) for a JSON-RPC request, an HTTP+JSON one (`{ error: { … } }`) for
 * any other — never one binding's body for the other's request, which would lose its status.
 */
async function isA2AErrorBody(response: Response, isJsonRpc: boolean): Promise<boolean> {
  const body = await bodyOf(response);
  if (!isRecord(body) || !isRecord(body.error)) return false;
  return isJsonRpc === "jsonrpc" in body;
}

/** A `401` / `403` naming an `a2a.caller-*` code: an AGBoss server refused the caller (#387). */
async function callerRejectionOf(response: Response): Promise<A2AError.CallerRejected | undefined> {
  if (response.status !== HTTP_UNAUTHORIZED && response.status !== HTTP_FORBIDDEN) return undefined;
  const body = await bodyOf(response);
  const wireCode = String(isRecord(body) ? body.code : undefined);
  if (!/^a2a\.caller-[a-z-]{1,40}$/u.test(wireCode)) return undefined;
  // the server's reason is its own text: the code says what happened
  return new A2AError.CallerRejected({
    httpStatus: response.status,
    wireCode,
    message: `the A2A server rejected the caller (${String(response.status)} ${wireCode})`,
  });
}

const urlOfInput = (input: Parameters<typeof fetch>[0]): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const isRedirect = (response: Response): boolean =>
  response.type === "opaqueredirect" ||
  (response.status >= HTTP_REDIRECTS && response.status < HTTP_NOT_REDIRECTS);

type MadeHeaders = Pick<AnsweredRequest, "sent"> & { readonly headers: Headers };

/** The request's headers: the client's (static, then `getHeaders()`), the SDK's own last, the idempotency key of the `refused` one it repeats; and the secrets in them. */
async function headersFor(
  headersOf: () => Promise<Record<string, string>>,
  init: RequestInit | undefined,
  refused: AnsweredRequest | undefined,
): Promise<MadeHeaders> {
  try {
    const extra = await headersOf();
    const headers = sentHeadersOf({ headers: extra });
    const own = { ...Object.fromEntries(new Headers(init?.headers)), ...keptKeysOf(refused) };
    for (const [name, value] of Object.entries(own)) headers.set(name, value);
    return { headers, sent: secretsIn(extra) };
  } catch (error) {
    throw new A2ANotSentError(error); // a token refresh that failed, a value no header can carry: nothing went out
  }
}

/**
 * The mesh's own header of this hop (#1320): set last, so neither the client's `headers` nor its
 * `getHeaders()` can name it; a hop with nothing to sign carries none (never a stale one), and one
 * that leaves only signed is then not sent (#1619).
 */
function withMeshHeader(
  headers: Headers,
  audience: string | undefined,
  request: OutboundHttpRequest,
) {
  const signature = meshHttpHeaderOf(audience, request);
  if (signature !== undefined) headers.set(MESH_HTTP_HEADER, signature);
  else if (isSignedOnly(request)) throw new A2ANotSentError(new Error(UNSIGNED));
  else headers.delete(MESH_HTTP_HEADER);
}

/** The init of one hop: the request's own, the merged headers (the mesh's last), no redirect followed. */
function hopInitOf(
  init: RequestInit | undefined,
  headers: Headers,
  audience: string | undefined,
  hop: { readonly url: string; readonly home: string },
): RequestInit {
  const { url, home } = hop;
  const isHome = new URL(url).origin === new URL(home).origin;
  // a hop that leaves the origin the request was made to is never signed: its header would be
  // replayable there (#1320)
  withMeshHeader(headers, isHome ? audience : undefined, {
    url,
    method: init?.method ?? "GET",
    body: init?.body,
  });
  return { ...init, headers, redirect: "manual" };
}

/** One fetch: a network failure as `A2ANetworkError`, one a `fetcher` says it never sent as `A2ANotSentError`, an aborted one as its reason. */
async function fetchedOnce(init: RequestInit, send: () => Promise<Response>): Promise<Response> {
  try {
    return await send();
  } catch (error) {
    if (init.signal?.aborted === true) throw init.signal.reason;
    // the client's own `fetcher` says that it sent nothing
    if (error instanceof A2AError.Unavailable && error.sent === false)
      throw new A2ANotSentError(error);
    throw new A2ANetworkError(error);
  }
}

/** `fetchedOnce`, its answer judged: whether it proves that nothing ran (`isNotExecutedAnswer`). */
function judgedFetch(fetcher: typeof fetch, url: string, init: RequestInit, isJsonRpc: boolean) {
  const binding = isJsonRpc ? "a2a-json-rpc" : "a2a-rest";
  const prepare = () => Promise.resolve(); // the headers are there: their failure is `A2ANotSentError`
  const request = { binding, body: init.body, prepare, isOwnFetch: fetcher === fetch } as const;
  // judged by the fetch's own error: what proves that nothing left is its cause
  return fetchedOnce(init, () => judgedAnswer(request, () => fetcher(url, init)));
}

/** Where a hop of a request is: its URL, its method, the redirects followed so far. */
interface Hop {
  readonly url: string;
  readonly isGet: boolean;
  readonly redirects: number;
}

/** A redirect followed on the client's origins (a `GET` only, up to three): the next URL. */
function redirectedOf(policy: OriginPolicy, response: Response, hop: Hop): string {
  const location = response.headers.get("location");
  if (location === null || !hop.isGet || hop.redirects >= MAX_REDIRECTS) {
    throw new HttpStatusError(response.status);
  }
  const next = new URL(location, hop.url).href;
  const elsewhere = originRefusalOf(policy, next, A2AOriginSite.Redirect);
  if (elsewhere !== undefined) throw elsewhere;
  return next;
}

/** The URL a redirect leads to (`redirectedOf`); none for an answer — one from another origin (a fetcher that followed a redirect itself) is refused. */
function nextOf(policy: OriginPolicy, response: Response, hop: Hop): string | undefined {
  if (isRedirect(response)) return redirectedOf(policy, response, hop);
  const answeredFrom = response.url === "" ? hop.url : response.url;
  const elsewhere = originRefusalOf(policy, answeredFrom, A2AOriginSite.Redirect);
  if (elsewhere !== undefined) throw elsewhere;
  return undefined;
}

/** An answer as the client takes it: a refused caller, an A2A error answer (for the SDK) or a status. */
async function answerOf(response: Response, isJsonRpc: boolean): Promise<Response> {
  if (response.ok) return response;
  const rejection = await callerRejectionOf(response);
  if (rejection !== undefined) throw rejection;
  if (await isA2AErrorBody(response, isJsonRpc)) return response;
  throw new HttpStatusError(response.status);
}

/**
 * The fetch every request of a client goes through: only to the client's origins (any other is
 * `A2AError.OriginRefused`, nothing sent — so its headers never leave them), redirects never followed by
 * the fetcher (`redirect: "manual"`), the caller's headers on each request, a request its authentication
 * refused sent once more with a renewed secret (`renewedOnce`, #1619), the answer as `answerOf` takes it — and, for a send that asked for `echo.uri`, whether its answer echoed it.
 */
export function wireFetchOf(
  fetcher: typeof fetch,
  headersOf: () => Promise<Record<string, string>>,
  policy: OriginPolicy,
  echo?: EchoWatch,
  audience?: string,
): typeof fetch {
  /** The request with what its headers hold now, its redirects followed: its answer, and what it was made of. */
  const sentNow = async (home: string, init: RequestInit | undefined, made: MadeHeaders) => {
    const isGet = (init?.method ?? "GET").toUpperCase() === "GET";
    const isJsonRpc = isJsonRpcBody(init?.body);
    for (let url = home, redirects = 0; ; redirects += 1) {
      const hop = hopInitOf(init, made.headers, audience, { url, home });
      const target = url;
      const send = () => judgedFetch(fetcher, target, hop, isJsonRpc);
      const answer = await answered(send, hop, made.sent);
      const next = nextOf(policy, answer.response, { url, isGet, redirects });
      if (next === undefined) return answer;
      url = next;
    }
  };
  return async (input, init) => {
    const url = urlOfInput(input);
    const refused = originRefusalOf(policy, url, A2AOriginSite.Request);
    if (refused !== undefined) throw refused;
    let headers: RequestInit["headers"];
    const request = { url, method: init?.method ?? "GET", body: init?.body };
    const mayRepeat = () => mayRepeatA2A(request, audience);
    const ready: ReadyRequest = async (repeated) => {
      const made = await headersFor(headersOf, init, repeated);
      return async () => {
        // asked again as it leaves: the step may have ended since, and its signature with it
        if (repeated !== undefined && !mayRepeat()) throw new A2ANotSentError(undefined);
        const answer = await sentNow(url, init, made);
        // Stryker disable next-line OptionalChaining: equivalent: sentNow always passes hopInitOf() which is defined
        headers = answer.init?.headers;
        return answer;
      };
    };
    const response = await renewedOnce(ready, init?.signal ?? undefined, {
      endsWithCall: () => true,
      mayRepeat,
      isUnsent: (error) => error instanceof A2ANotSentError,
    });
    const answer = await answerOf(response, isJsonRpcBody(init?.body));
    if (echo !== undefined) {
      const asked = new Headers(headers);
      // Stryker disable next-line OptionalChaining: a request with no init asked for no extension (its headers are the client's only), so nothing reads its body
      observeEcho(echo.uri, { headers: asked, body: init?.body }, answer, echo.onEcho);
    }
    return answer;
  };
}
