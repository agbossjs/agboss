import { StepLocal } from "../core/step-local.js";
import { tracedFetch } from "./request-trace.js";
import { isNotExecutedAnswer, type AnswerBinding } from "./remote-answer.js";

/**
 * How the answer's verdict (`isNotExecutedAnswer`) gets from the fetch of a call to the error the call
 * fails with: the protocols' SDKs stand between the two and keep neither the status nor the body.
 */

/**
 * What is known of the call in flight. A call may make more than one request (MCP's SDK tells the
 * server of a call it gave up on): nothing ran only when every one of them is proven to have done
 * nothing, so a later refusal never speaks for an earlier request still unanswered.
 */
interface CallWatch {
  /** The call goes to an AGBoss application: only then its listener's own refusals count. */
  readonly isAGBossPeer: boolean;
  /** Requests on their way, unanswered, or whose answer proves nothing. */
  unproven: number;
  /** Requests that never left, or whose answer proves that nothing ran. */
  proven: number;
}

const isNotExecuted = (watch: CallWatch): boolean => watch.unproven === 0 && watch.proven > 0;

const storage = new StepLocal<CallWatch>();

/** Runs a call to an AGBoss application or another peer; what it throws is `failed`'s error, told whether nothing certainly ran. */
export async function withAnswerWatch<T>(
  isAGBossPeer: boolean,
  call: () => Promise<T>,
  failed: (error: unknown, isProven: boolean) => unknown,
): Promise<T> {
  const watch: CallWatch = { isAGBossPeer, unproven: 0, proven: 0 };
  try {
    return await storage.run(watch, call);
  } catch (error) {
    throw failed(error, isNotExecuted(watch));
  }
}

/** Whether this runs in a watched call: what may do work at the peer. */
export const isInWatchedCall = (): boolean => storage.getStore() !== undefined;

/** Whether this runs in a watched call to an AGBoss application; in no call, or one to another peer, it does not. */
export const isCallToAGBoss = (): boolean => storage.getStore()?.isAGBossPeer === true;

/** The JSON of a text; `undefined` when it is none. */
function jsonOf(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // falling off returns undefined
  }
  return undefined;
}

/** Whether a request's body is a JSON-RPC one (it names `jsonrpc`); one that is no text is none. */
export function isJsonRpcBody(body: unknown): boolean {
  const request = jsonOf(body);
  return typeof request === "object" && request !== null && "jsonrpc" in request;
}

/** The JSON-RPC id of a request's body; `undefined` when it has none. */
function requestIdOf(body: unknown): unknown {
  const request = jsonOf(body);
  return typeof request === "object" && request !== null ? Reflect.get(request, "id") : undefined;
}

const EVENT_STREAM = /^\s*text\/event-stream\b/iu;
const JSON_TYPE = /^[^;]*\bjson\b/iu;

/** One request of a call. */
export interface JudgedRequest<TPrepared> {
  readonly binding: AnswerBinding;
  /** Its body, as it goes out. */
  readonly body: unknown;
  /** What it needs before it leaves (its headers): when that fails, it was never sent. */
  readonly prepare: () => Promise<TPrepared>;
  /**
   * It goes out through the platform's `fetch`: a connection that was never made (DNS, a refused
   * connection, a failed TLS handshake) then proves that it never left (`tracedFetch`).
   */
  readonly isOwnFetch: boolean;
}

/** Whether `response` proves that the request it answers was not carried out; one a redirect led to answers another request. */
async function isProofOf(
  request: JudgedRequest<unknown>,
  response: Response,
  isAGBossPeer: boolean,
): Promise<boolean> {
  if (response.redirected) return false;
  const rawType = response.headers.get("content-type");
  // Stryker disable next-line StringLiteral: equivalent: any non-JSON, non-SSE fallback fails both regexes
  const type = rawType ?? "";
  const text = JSON_TYPE.test(type)
    ? await response
        .clone()
        .text()
        .catch(() => undefined)
    : undefined;
  return isNotExecutedAnswer({
    binding: request.binding,
    isAGBossPeer,
    status: response.status,
    isStream: EVENT_STREAM.test(type),
    body: jsonOf(text),
    requestId: requestIdOf(request.body),
  });
}

/** Makes what a request needs (its headers) apart from sending it: when that fails, it was never sent; until then it may yet leave. */
export async function preparedApart<T>(prepare: () => Promise<T>): Promise<T> {
  const watch = storage.getStore();
  if (watch === undefined) return await prepare();
  watch.unproven += 1;
  try {
    return await prepare();
  } catch (error) {
    watch.proven += 1;
    throw error;
  } finally {
    watch.unproven -= 1;
  }
}

/** Makes one request: its answer handed on as it is, judged when a call is watched. */
export async function judgedAnswer<TPrepared>(
  request: JudgedRequest<TPrepared>,
  send: (prepared: TPrepared) => Promise<Response>,
): Promise<Response> {
  const active = storage.getStore();
  if (active === undefined) {
    const prepared = await request.prepare();
    return request.isOwnFetch
      ? await tracedFetch(
          () => send(prepared),
          () => undefined,
        )
      : await send(prepared);
  }
  const didNothing = (): void => {
    active.unproven -= 1;
    active.proven += 1;
  };
  active.unproven += 1;
  const prepared = await request.prepare().catch((error: unknown) => {
    didNothing();
    throw error;
  });
  const response = await (request.isOwnFetch
    ? tracedFetch(() => send(prepared), didNothing)
    : send(prepared));
  if (await isProofOf(request, response, active.isAGBossPeer)) didNothing();
  return response;
}
